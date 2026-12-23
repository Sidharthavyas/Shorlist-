import type { Env } from './env';
import { owner } from './env';
import { DEFAULTS, canonicalUrl, experience, location, roleAllowed, match, MATCH_ENGINE, type Settings } from './domain';
import type { NormalizedJob } from '../../../contracts/domain';
import { INITIAL_FEEDS } from './providers';
import workspaceSchema from '../../../config/workspace-schema.json';
const initialized=new WeakMap<D1Database,Set<string>>(),schemas=new WeakMap<D1Database,Promise<void>>();

export const now = () => new Date().toISOString();
export async function hash(value:string) { return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))].map(x=>x.toString(16).padStart(2,'0')).join(''); }
export async function settings(env:Env):Promise<{data:Settings;revision:number}> {
  const row = await env.DB.prepare('SELECT * FROM settings WHERE user_id=?').bind(owner(env)).first<{data_json:string;revision:number;maximum_experience:number;minimum_match_score:number}>();
  return {data:{...DEFAULTS,...JSON.parse(row?.data_json ?? '{}'),maximum_experience:row?.maximum_experience ?? 2,minimum_match_score:row?.minimum_match_score ?? 70},revision:row?.revision ?? 1};
}
export async function initialize(env:Env, subject:string, email:string) {
  if(initialized.get(env.DB)?.has(owner(env)))return;
  if(env.MULTI_USER==='enabled'){
    let schema=schemas.get(env.DB);
    if(!schema){schema=(async()=>{if(!await env.DB.prepare("SELECT name FROM sqlite_master WHERE name='job_decisions'").first())await env.DB.batch(workspaceSchema.flatMap(sql=>sql.split(';').filter(statement=>statement.trim()).map(statement=>env.DB.prepare(statement))));})().catch(error=>{schemas.delete(env.DB);throw error;});schemas.set(env.DB,schema);}
    await schema;
  }
  const t=now();
  await env.DB.batch([
    env.DB.prepare('INSERT OR IGNORE INTO users(id,access_subject,email,created_at) VALUES(?,?,?,?)').bind(owner(env),subject,email,t),
    env.DB.prepare('INSERT OR IGNORE INTO settings(user_id,data_json,updated_at) VALUES(?,?,?)').bind(owner(env),JSON.stringify(DEFAULTS),t),
    env.DB.prepare('INSERT OR IGNORE INTO profiles(user_id,data_json,updated_at) VALUES(?,?,?)').bind(owner(env),JSON.stringify({name:'',email,skills:[],education:[],experience:[],projects:[],verified_bullets:[]}),t),
    env.DB.prepare("INSERT OR IGNORE INTO job_sources(id,name) VALUES('freehire','FreeHire')"),
    env.DB.prepare("INSERT OR IGNORE INTO source_sync_state(source_id) VALUES('freehire')"),
    env.DB.prepare(`INSERT OR IGNORE INTO job_sources(id,name,config_json) VALUES ${INITIAL_FEEDS.map(()=>'(?,?,?)').join(',')}`).bind(...INITIAL_FEEDS.flatMap(f=>[f.id,f.name,JSON.stringify(f)])),
    env.DB.prepare('INSERT OR IGNORE INTO source_sync_state(source_id) SELECT id FROM job_sources WHERE id<>\'manual\''),
    // Databases created with the daily Himalayas interval move to the current one
    // and take one full walk, so the searches added with it are not cut short.
    env.DB.prepare("UPDATE source_sync_state SET last_completed_at=NULL WHERE source_id='himalayas' AND EXISTS(SELECT 1 FROM job_sources WHERE id='himalayas' AND json_extract(config_json,'$.interval')=1440)"),
    env.DB.prepare("UPDATE job_sources SET config_json=json_set(config_json,'$.interval',180) WHERE id='himalayas' AND json_extract(config_json,'$.interval')=1440")
  ]);
  let users=initialized.get(env.DB);if(!users){users=new Set();initialized.set(env.DB,users);}users.add(owner(env));
}
// Listings older than this are not worth applying to: they are not stored,
// and stored ones are pruned. Default 72 hours, bounded to one to seven days.
export const retentionMs=(env:Env)=>Math.max(24,Math.min(168,Number(env.JOB_RETENTION_HOURS)||72))*3600000;
export const staleJob=(env:Env,job:Pick<NormalizedJob,'posted_at'>)=>{const posted=Date.parse(job.posted_at??'');return Number.isFinite(posted)&&posted<Date.now()-retentionMs(env);};
// Private copies of a listing expire with its freshness window.
export const jobExpiry=(env:Env,job:Pick<NormalizedJob,'posted_at'>)=>{const posted=Date.parse(job.posted_at??'');return new Date(Math.max(Date.now()+3600000,(Number.isFinite(posted)?posted:Date.now())+retentionMs(env))).toISOString();};
export interface ProfileFacts {revision:number;skills:string[];context:string;}
// One profile read per invocation, shared by every job scored in that run.
export async function profileFacts(env:Env):Promise<ProfileFacts> {
  const row=await env.DB.prepare('SELECT revision,data_json FROM profiles WHERE user_id=?').bind(owner(env)).first<{revision:number;data_json:string}>();
  const facts=JSON.parse(row?.data_json ?? '{}');
  return {revision:row?.revision ?? 1,skills:(facts.skills ?? []) as string[],context:[facts.headline,facts.professional_summary,...(facts.experience??[]),...(facts.projects??[])].filter(Boolean).join(' ')};
}
// Deterministic scoring is cheap, so it runs inline instead of fanning out one
// queue task, outbox row, consumer invocation and snapshot upload per job.
export function matchStatements(env:Env,job:NormalizedJob,jobId:string,jobRevision:number,config:{data:Settings;revision:number},profile:ProfileFacts,sample:boolean){
  const score=match(job,profile.skills,config.data,profile.context);
  if(!score)return {statements:[] as D1PreparedStatement[],notify:false};
  const t=now(),notify=score.score>=config.data.minimum_match_score&&!sample&&!!config.data.notifications_enabled;
  const statements=[env.DB.prepare('INSERT INTO job_matches(user_id,job_id,score,breakdown_json,analysis_json,profile_revision,settings_revision,job_revision,engine_version,created_at) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(user_id,job_id) DO UPDATE SET score=excluded.score,breakdown_json=excluded.breakdown_json,analysis_json=excluded.analysis_json,profile_revision=excluded.profile_revision,settings_revision=excluded.settings_revision,job_revision=excluded.job_revision,engine_version=excluded.engine_version,created_at=excluded.created_at').bind(owner(env),jobId,score.score,JSON.stringify(score.breakdown),JSON.stringify(score),profile.revision,config.revision,jobRevision,MATCH_ENGINE,t)];
  if(notify)statements.push(env.DB.prepare("INSERT OR IGNORE INTO notifications(id,user_id,job_id,channel,event_key,state,created_at) VALUES(?,?,?,'TELEGRAM',?,'PENDING',?)").bind(crypto.randomUUID(),owner(env),jobId,`new:${jobId}`,t));
  return {statements,notify};
}
// Unchanged listings are re-seen on every feed walk. Verification only needs
// to stay well inside the seven-day expiry window, and the public catalog only
// needs a fresh snapshot before the stored copy expires.
const VERIFY_EVERY=20*3600000, SNAPSHOT_EVERY=2*86400000;
const NEVER='1970-01-01T00:00:00.000Z';
interface Master {id:string;revision:number;first_seen_at:string;}
interface Existing extends Master {availability:string;last_verified_at:string|null;source_content_hash:string;snapshot_at:string|null;}
interface KnownJobs {looked:Set<string>;refs:Map<string,Existing>;urls:Map<string,Master>;}
// Shared by every job saved in one invocation. storageDown is set by the first
// failed upload, so an outage costs one request instead of one per job.
export interface SaveContext {profile?:ProfileFacts|Promise<ProfileFacts>;known?:KnownJobs;storageDown?:boolean;}
// Free Workers may run 50 D1 queries per invocation and a batch counts as one.
// Looking a page up in one batch leaves a single query per job that changed.
export const LOOKUP_CHUNK=80;
export async function lookupJobs(env:Env,context:SaveContext,source:string,jobs:NormalizedJob[]){
  const ids=[...new Set(jobs.map(job=>job.external_id))],urls=[...new Set(jobs.map(job=>canonicalUrl(job.apply_url)).filter(url=>!!url))] as string[];
  if(!ids.length)return;
  const marks=(values:unknown[])=>values.map(()=>'?').join(',');
  const [refs,masters]=await env.DB.batch<any>([
    env.DB.prepare(`SELECT r.external_id,j.id,j.revision,j.first_seen_at,j.availability,j.last_verified_at,r.content_hash source_content_hash,r.last_seen_at snapshot_at FROM job_source_refs r JOIN jobs j ON j.id=r.job_id WHERE r.source_id=? AND r.external_id IN (${marks(ids)})`).bind(source,...ids),
    ...(urls.length?[env.DB.prepare(`SELECT id,revision,first_seen_at,canonical_apply_url FROM jobs WHERE canonical_apply_url IN (${marks(urls)})`).bind(...urls)]:[])
  ]);
  const known=context.known??={looked:new Set(),refs:new Map(),urls:new Map()};
  for(const id of ids)known.looked.add(`${source}|${id}`);
  for(const row of refs.results)known.refs.set(`${source}|${row.external_id}`,row);
  for(const row of masters?.results??[])if(!known.urls.has(row.canonical_apply_url))known.urls.set(row.canonical_apply_url,row);
}
export async function saveJob(env:Env, job:NormalizedJob, config:{data:Settings;revision:number}, sample=false, raw?:unknown, context:SaveContext={}) {
  const t=now(), canonical=canonicalUrl(job.apply_url), contentHash=await hash(JSON.stringify({...job,first_seen_at:undefined}));
  const refKey=`${job.source}|${job.external_id}`,known=context.known?.looked.has(refKey)?context.known:undefined;
  const existing = known ? known.refs.get(refKey)??null : await env.DB.prepare('SELECT j.id,j.revision,j.first_seen_at,j.availability,j.last_verified_at,r.content_hash source_content_hash,r.last_seen_at snapshot_at FROM jobs j JOIN job_source_refs r ON r.job_id=j.id WHERE r.source_id=? AND r.external_id=?').bind(job.source,job.external_id).first<Existing>();
  const unchanged=!!existing&&existing.source_content_hash===contentHash;
  if(unchanged&&existing.availability===job.availability&&Date.now()-Date.parse(existing.last_verified_at??'')<VERIFY_EVERY)return {id:existing.id,duplicate:true,notify:false,wrote:false};
  let master:Master|null=existing;
  // Only a specific application path or requisition query is strong enough for cross-source merging.
  if (!master && canonical) {
    const u=new URL(canonical),last=u.pathname.split('/').filter(Boolean).at(-1) ?? '';
    const generic=/^(?:jobs?|careers?|openings?|opportunities|apply|positions?|vacancies|search)$/i.test(last);
    const specific=!generic && (/\/[^/]+\/[^/]+/.test(u.pathname) || /[?&](?:gh_jid|job|jobid|requisition|id)=/i.test(u.search));
    if(specific)master=known?known.urls.get(canonical)??null:await env.DB.prepare('SELECT id,revision,first_seen_at FROM jobs WHERE canonical_apply_url=? LIMIT 1').bind(canonical).first();
  }
  const id=master?.id ?? crypto.randomUUID(), revision=(master?.revision ?? 0)+1;
  job.first_seen_at=master?.first_seen_at ?? job.first_seen_at;
  const snapshotRevision=unchanged?master!.revision:revision;
  const snapshotKey=`jobs/snapshots/${job.source}/${id}-${snapshotRevision}-raw.json`;
  const e=experience(job,config.data.maximum_experience,config.data), l=location(job,config.data), eligibleRole=roleAllowed(job.title,config.data);
  // job_source_refs.last_seen_at records when the public snapshot was last
  // stored, so unchanged listings refresh it at most every SNAPSHOT_EVERY.
  const upload=!unchanged||Date.now()-Date.parse(existing!.snapshot_at??'')>=SNAPSHOT_EVERY;
  let uploaded=false;
  if(upload&&!context.storageDown){
    const catalog={...job,id,revision:snapshotRevision,experience_status:e.classification,experience_min:e.min_years,experience_max:e.max_years,location_status:l.status,location_reason:l.reason,role_status:eligibleRole?'ELIGIBLE':'NOT_ELIGIBLE',experience:e,normalized_json:JSON.stringify(job),is_sample:sample?1:0};
    // The snapshot is only a public copy. A full or offline MongoDB must not stop
    // the job itself from being saved; the copy is retried on a later refresh.
    try{await env.FILES.put(snapshotKey,JSON.stringify({raw:raw??job,_shortlist_catalog:catalog}),{httpMetadata:{contentType:'application/json'},expiresAt:jobExpiry(env,job)});uploaded=true;}
    catch(error){context.storageDown=true;console.warn(JSON.stringify({event:'snapshot_upload_failed',code:error instanceof Error&&/^PRIVATE_STORAGE_\d+$/.test(error.message)?error.message:'PRIVATE_STORAGE_ERROR'}));}
  }
  if (unchanged) {
    await env.DB.batch([env.DB.prepare('UPDATE jobs SET last_seen_at=?,last_verified_at=?,availability=? WHERE id=?').bind(t,t,job.availability,id),...(uploaded?[env.DB.prepare('UPDATE job_source_refs SET last_seen_at=?,snapshot_key=? WHERE source_id=? AND external_id=?').bind(t,snapshotKey,job.source,job.external_id)]:[])]);
    if(known)Object.assign(existing!,{availability:job.availability,last_verified_at:t});
    return {id,duplicate:true,notify:false,wrote:true};
  }
  const fingerprint=await hash(`${job.company.toLowerCase()}|${job.title.toLowerCase()}|${job.location.toLowerCase()}`);
  const scored=eligibleRole&&e.classification==='ELIGIBLE'&&l.status==='COMPATIBLE'&&job.availability==='OPEN'?matchStatements(env,job,id,revision,config,await (context.profile ??= profileFacts(env)),sample):{statements:[],notify:false};
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO jobs(id,company,title,normalized_title,description,requirements_json,location,remote_type,allowed_countries_json,location_status,location_reason,role_status,role_reason,experience_status,experience_min,experience_max,job_url,apply_url,canonical_apply_url,fingerprint,salary_json,employment_type,seniority,availability,posted_at,first_seen_at,last_seen_at,last_verified_at,content_hash,revision,decision_settings_revision,created_at,updated_at,normalized_json,is_sample)
      VALUES(${Array(35).fill('?').join(',')}) ON CONFLICT(id) DO UPDATE SET description=excluded.description,title=excluded.title,normalized_title=excluded.normalized_title,requirements_json=excluded.requirements_json,remote_type=excluded.remote_type,location=excluded.location,allowed_countries_json=excluded.allowed_countries_json,location_status=excluded.location_status,location_reason=excluded.location_reason,role_status=excluded.role_status,role_reason=excluded.role_reason,experience_status=excluded.experience_status,experience_min=excluded.experience_min,experience_max=excluded.experience_max,apply_url=excluded.apply_url,canonical_apply_url=excluded.canonical_apply_url,availability=excluded.availability,posted_at=CASE WHEN excluded.posted_at>jobs.posted_at THEN excluded.posted_at ELSE jobs.posted_at END,last_seen_at=excluded.last_seen_at,last_verified_at=excluded.last_verified_at,content_hash=excluded.content_hash,revision=excluded.revision,decision_settings_revision=excluded.decision_settings_revision,updated_at=excluded.updated_at,normalized_json=excluded.normalized_json`)
      .bind(id,job.company,job.title,job.title.toLowerCase(),job.description,JSON.stringify(job.requirements),job.location,job.remote_type,JSON.stringify(job.allowed_countries),l.status,l.reason,eligibleRole?'ELIGIBLE':'NOT_ELIGIBLE',eligibleRole?'Target development role':'Excluded role',e.classification,e.min_years,e.max_years,job.job_url,job.apply_url,canonical,fingerprint,JSON.stringify(job.salary),job.employment_type,job.seniority,job.availability,job.posted_at,job.first_seen_at,t,t,contentHash,revision,config.revision,t,t,JSON.stringify(job),sample?1:0),
    env.DB.prepare(`INSERT INTO job_source_refs(id,job_id,source_id,external_id,public_slug,source_url,source_apply_url,snapshot_key,content_hash,first_seen_at,last_seen_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source_id,external_id) DO UPDATE SET last_seen_at=excluded.last_seen_at,content_hash=excluded.content_hash,snapshot_key=COALESCE(excluded.snapshot_key,job_source_refs.snapshot_key)`).bind(crypto.randomUUID(),id,job.source,job.external_id,job.public_slug,job.job_url,job.apply_url,uploaded?snapshotKey:null,contentHash,t,uploaded?t:NEVER),
    env.DB.prepare('INSERT INTO job_experience_analysis VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').bind(crypto.randomUUID(),id,revision,e.classification,e.min_years,e.max_years,e.confidence,e.reason,JSON.stringify(e.evidence),e.parser_version,'DETERMINISTIC',t),
    ...scored.statements,
    env.DB.prepare('DELETE FROM job_skills WHERE job_id=?').bind(id),
    ...job.skills.map(skill=>env.DB.prepare("INSERT INTO job_skills(job_id,skill,requirement_type,evidence) VALUES(?,?,'MENTIONED',?)").bind(id,skill,`Source technology evidence: ${skill}`))
  ]);
  if(known){
    const saved={id,revision,first_seen_at:job.first_seen_at};
    // Several listings can share one job, so every remembered row moves on together.
    for(const row of [...known.refs.values(),...known.urls.values()])if(row.id===id)row.revision=revision;
    known.refs.set(refKey,{...saved,availability:job.availability,last_verified_at:t,source_content_hash:contentHash,snapshot_at:uploaded?t:NEVER});
    if(canonical&&!known.urls.has(canonical))known.urls.set(canonical,saved);
  }
  return {id,duplicate:false,notify:scored.notify,wrote:true};
}
export async function dispatch(env:Env) {
  const token=crypto.randomUUID(),t=now();
  const rows=await env.DB.prepare('UPDATE outbox SET dispatch_token=?,dispatch_until=? WHERE id IN (SELECT id FROM outbox WHERE completed_at IS NULL AND available_at<=? AND (dispatched_at IS NULL OR dispatched_at<?) AND (dispatch_until IS NULL OR dispatch_until<=?) LIMIT 5) RETURNING id,payload_json').bind(token,new Date(Date.now()+90000).toISOString(),t,new Date(Date.now()-600000).toISOString(),t).all<{id:string;payload_json:string}>();
  try{for(const row of rows.results){
    await env.TASKS.send(JSON.parse(row.payload_json));
    await env.DB.prepare('UPDATE outbox SET dispatched_at=?,attempts=attempts+1,dispatch_token=NULL,dispatch_until=NULL WHERE id=? AND dispatch_token=?').bind(now(),row.id,token).run();
  }}finally{
    // Release only rows claimed by this dispatch. A token-only UPDATE scans all
    // completed history on every invocation, including otherwise empty drains.
    if(rows.results.length)await env.DB.batch(rows.results.map(row=>env.DB.prepare('UPDATE outbox SET dispatch_token=NULL,dispatch_until=NULL WHERE id=? AND dispatch_token=?').bind(row.id,token)));
  }
}
