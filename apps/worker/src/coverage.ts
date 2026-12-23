import type { Env } from './env';
import { now, saveJob, settings, profileFacts, matchStatements, staleJob, lookupJobs, LOOKUP_CHUNK, type SaveContext } from './store';
import type { NormalizedJob } from '../../../contracts/domain';
import { roleAllowed, MATCH_ENGINE } from './domain';
import { owner } from './env';
import { fetchFeed, normalizeFeed, FeedError, HIMALAYAS_QUERIES, type Feed } from './providers';

type Cursor={pageKey?:string;offset:number;upstream:string|null;next?:string|null;v?:number;skip?:number;};
// Per invocation the free plan allows 50 D1 queries and 50 external requests.
// A written job costs one of each; unchanged jobs cost neither. The rest is left
// for the lease, cursor, queue fallback and scheduler around this function.
const MAX_WRITES=24, MAX_JOBS=LOOKUP_CHUNK*3;
export const queueNotifications=async(env:Env)=>{if(env.TELEGRAM_BOT_TOKEN&&env.TELEGRAM_CHAT_ID)await env.TASKS.send({kind:'NOTIFICATIONS'});};
// Repeat walks go back this far past the previous one, so listings that reach
// the feed late or slightly out of order are still picked up.
const WALK_OVERLAP=24*3600000;
export async function syncFeed(env:Env,id:string){
  const row=await env.DB.prepare('SELECT * FROM job_sources WHERE id=? AND enabled=1').bind(id).first<{id:string;name:string;config_json:string}>();
  if(!row)return {state:'DISABLED'};
  const feed={...JSON.parse(row.config_json),id:row.id,name:row.name} as Feed;
  if(!feed.provider)return {state:'NOT_CONFIGURED'};
  const t=now(),token=crypto.randomUUID();
  const lease=await env.DB.prepare('UPDATE source_sync_state SET lease_token=?,lease_until=?,queued_until=NULL,run_started_at=COALESCE(run_started_at,?) WHERE source_id=? AND (lease_until IS NULL OR lease_until<?) AND (next_retry_at IS NULL OR next_retry_at<=?) AND (cursor IS NOT NULL OR last_completed_at IS NULL OR last_completed_at<=?) RETURNING *').bind(token,new Date(Date.now()+120000).toISOString(),t,id,t,t,new Date(Date.now()-feed.interval*60000).toISOString()).first<{cursor:string|null;counters_json:string;run_started_at:string;last_completed_at:string|null}>();
  if(!lease)return {state:'BUSY_OR_NOT_DUE'};
  const cursor:Cursor=lease.cursor?JSON.parse(lease.cursor):{offset:0,upstream:null};
  const counters=lease.cursor?JSON.parse(lease.counters_json):{fetched:0,stored:0,duplicates:0,invalid_records:0,skipped:0,pages:0};
  try{
    const config=await settings(env),context:SaveContext={};
    let candidates:{raw:unknown;job:NormalizedJob}[]=[],cached=false;
    const keep=(raw:unknown)=>{try{const job=normalizeFeed(feed,raw,lease.run_started_at);return job&&!staleJob(env,job)&&roleAllowed(job.title,config.data)?{raw,job}:null;}catch{return null;}};
    const dayLater=new Date(Date.now()+86400000).toISOString();
    if(cursor.pageKey){
      const stored=await env.FILES.get(cursor.pageKey).catch(()=>null);if(!stored)throw new FeedError('PAGE_CACHE_MISSING');
      let raws=JSON.parse(await stored.text()) as unknown[];
      // Version-1 cursors cached the whole page and indexed into it.
      if(!cursor.v){raws=raws.slice(cursor.offset);cursor.offset=0;}
      candidates=raws.map(keep).filter(x=>!!x);cached=true;
    }else{
      // Filter the whole page once, before anything is stored. Most board
      // listings are non-engineering or senior roles and never need a write.
      const page=await fetchFeed(feed,cursor.upstream);cursor.next=page.next;cursor.offset=cursor.skip??0;counters.pages++;
      let invalid=0,valid=0,old=0;
      const reached=lease.last_completed_at?Date.parse(lease.last_completed_at)-WALK_OVERLAP:0;
      for(let i=0;i<page.jobs.length;i++){
        counters.fetched++;
        let job;try{job=normalizeFeed(feed,page.jobs[i],lease.run_started_at);}catch{invalid++;counters.invalid_records++;if(invalid<=3&&!context.storageDown)await env.FILES.put(`jobs/quarantine/${id}/${token}-${i}.json`,JSON.stringify(page.jobs[i]),{expiresAt:dayLater}).catch(()=>{context.storageDown=true;});continue;}
        if(job){valid++;if(staleJob(env,job)||Date.parse(job.posted_at??'')<reached)old++;}
        if(job&&staleJob(env,job)){counters.skipped++;continue;}
        if(!job||!roleAllowed(job.title,config.data)){counters.skipped++;continue;}
        candidates.push({raw:page.jobs[i],job});
      }
      if(page.jobs.length>3&&invalid>page.jobs.length/2)throw new FeedError('SOURCE_SCHEMA_DRIFT');
      // These feeds are newest-first: a page of only old or already-walked
      // listings means every later page is older still, so stop walking it.
      if(valid>0&&old===valid&&cursor.next){
        if(feed.provider==='jobicy')cursor.next=null;
        else if(feed.provider==='himalayas'){const position=cursor.upstream?JSON.parse(cursor.upstream) as {query:number}:{query:0};cursor.next=position.query<HIMALAYAS_QUERIES.length-1?JSON.stringify({query:position.query+1,page:1}):null;}
      }
    }
    let i=cursor.offset,writes=0,processed=0,notify=false;
    for(;i<candidates.length&&writes<MAX_WRITES&&processed<MAX_JOBS;i++){
      if(processed%LOOKUP_CHUNK===0)await lookupJobs(env,context,feed.id,candidates.slice(i,i+LOOKUP_CHUNK).map(x=>x.job));
      const result=await saveJob(env,candidates[i].job,config,false,candidates[i].raw,context);
      processed++;counters.stored++;if(result.duplicate)counters.duplicates++;if(result.wrote)writes++;if(result.notify)notify=true;
    }
    const pageDone=i>=candidates.length,complete=pageDone&&!cursor.next;
    let next:Cursor;
    if(pageDone)next={offset:0,upstream:cursor.next??null};
    else if(cached)next={...cursor,offset:i,v:2};
    else{
      // Only the unprocessed relevant listings are cached for the continuation.
      const pageKey=`jobs/feeds/${id}/${token}.json`;
      const saved=!context.storageDown&&await env.FILES.put(pageKey,JSON.stringify(candidates.slice(i).map(x=>x.raw)),{expiresAt:dayLater}).then(()=>true,()=>false);
      // Without storage the page is fetched again and resumed by position.
      next=saved?{pageKey,offset:0,upstream:cursor.upstream,next:cursor.next,v:2}:{offset:0,upstream:cursor.upstream,skip:i};
    }
    // Spread Himalayas page requests across the queue to stay under its rate limit.
    const continuationDelay=feed.provider==='himalayas'&&pageDone?2:0;
    await env.DB.prepare('UPDATE source_sync_state SET cursor=?,last_completed_at=CASE WHEN ? THEN ? ELSE last_completed_at END,run_started_at=CASE WHEN ? THEN NULL ELSE run_started_at END,lease_token=NULL,lease_until=NULL,next_retry_at=NULL,last_error_code=NULL,counters_json=? WHERE source_id=? AND lease_token=?').bind(complete?null:JSON.stringify(next),complete?1:0,now(),complete?1:0,JSON.stringify(counters),id,token).run();
    if(notify)await queueNotifications(env);
    // Queue publication before cache deletion makes the committed cursor recoverable.
    if(!complete)await env.TASKS.send({kind:'SYNC_FEED',source_id:id},{delaySeconds:continuationDelay});
    if(pageDone&&cursor.pageKey)await env.FILES.delete(cursor.pageKey).catch(()=>{});
    return {state:complete?'COMPLETE':'RESUMABLE',...counters};
  }catch(error){
    const code=error instanceof FeedError?error.code:'SOURCE_CONTRACT_OR_FETCH_ERROR';
    const reset=code==='UPSTREAM_400'||code==='PAGE_CACHE_MISSING';
    await env.DB.prepare('UPDATE source_sync_state SET lease_token=NULL,lease_until=NULL,last_error_code=?,next_retry_at=?,cursor=CASE WHEN ? THEN NULL ELSE cursor END,run_started_at=CASE WHEN ? THEN NULL ELSE run_started_at END WHERE source_id=? AND lease_token=?').bind(code,new Date(Date.now()+(error instanceof FeedError?error.retryAfter:300)*1000).toISOString(),reset?1:0,reset?1:0,id,token).run();
    // A failed first page has no persisted cursor; subsequent runs start it safely again.
    throw new Error(`${id}: ${code}`);
  }
}
export async function queueCoverage(env:Env){
  const t=now();
  const rows=await env.DB.prepare("UPDATE source_sync_state SET queued_until=? WHERE source_id IN (SELECT s.id FROM job_sources s JOIN source_sync_state t ON t.source_id=s.id WHERE s.enabled=1 AND s.id<>'freehire' AND json_extract(s.config_json,'$.provider') IS NOT NULL AND (t.next_retry_at IS NULL OR t.next_retry_at<=?) AND (t.lease_until IS NULL OR t.lease_until<=?) AND (t.queued_until IS NULL OR t.queued_until<=?) AND (t.cursor IS NOT NULL OR t.last_completed_at IS NULL OR julianday(t.last_completed_at)<=julianday(?)-COALESCE(json_extract(s.config_json,'$.interval'),360)/1440.0) ORDER BY COALESCE(t.last_completed_at,''),s.id LIMIT 12) RETURNING source_id").bind(new Date(Date.now()+120000).toISOString(),t,t,t,t).all<{source_id:string}>();
  for(const row of rows.results)await env.TASKS.send({kind:'SYNC_FEED',source_id:row.source_id});
  return rows.results.map(r=>r.source_id);
}
// Rescoring is computed in place, in D1 batches, walking job IDs with a cursor
// so jobs that no longer score cannot make the walk loop.
export async function refreshPatternMatches(env:Env,after=''){
  const config=await settings(env),profile=await profileFacts(env);
  let cursor=after,total=0,notify=false;
  for(let page=0;page<3;page++){
    const rows=await env.DB.prepare("SELECT j.id,j.revision,j.normalized_json,j.is_sample FROM jobs j LEFT JOIN job_matches m ON m.job_id=j.id AND m.user_id=? WHERE j.id>? AND j.availability='OPEN' AND j.role_status='ELIGIBLE' AND j.experience_status='ELIGIBLE' AND j.location_status='COMPATIBLE' AND (m.engine_version IS NULL OR m.engine_version<>? OR m.profile_revision<>? OR m.job_revision<>j.revision OR m.settings_revision<>?) ORDER BY j.id LIMIT 100").bind(owner(env),cursor,MATCH_ENGINE,profile.revision,config.revision).all<{id:string;revision:number;normalized_json:string;is_sample:number}>();
    const statements:D1PreparedStatement[]=[];
    for(const row of rows.results){const scored=matchStatements(env,JSON.parse(row.normalized_json) as NormalizedJob,row.id,row.revision,config,profile,!!row.is_sample);statements.push(...scored.statements);if(scored.notify)notify=true;}
    if(statements.length)await env.DB.batch(statements);
    total+=rows.results.length;
    if(rows.results.length<100){if(notify)await queueNotifications(env);return total;}
    cursor=rows.results.at(-1)!.id;
  }
  if(notify)await queueNotifications(env);
  await env.TASKS.send({kind:'REFRESH_MATCHES',after:cursor},{delaySeconds:10});
  return total;
}
