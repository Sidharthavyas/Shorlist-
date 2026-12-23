// Workers Free allows 50 D1 queries per invocation (a batch counts as one).
// Miniflare does not enforce it, so this wraps D1 and fails on query 51.
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import worker from '../work/runtime/apps/worker/src/index.js';
const LIMIT=50,description='0-2 years of professional experience. Build Python FastAPI backend services.';
const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("test")}}',compatibilityDate:'2026-10-23',d1Databases:['DB']}));
let checks=0;const pass=name=>{checks++;console.log('PASS '+name);};
const original=globalThis.fetch,warn=console.warn,log=console.log;
try{
 const DB=await mf.getD1Database('DB');for(const file of ['migrations/0001_initial.sql','migrations/0002_runtime.sql','migrations/0004_durable_work.sql','migrations/0006_read_budget.sql'])await DB.exec(readFileSync(file,'utf8').replace(/--[^\n]*/g,'').replace(/\r?\n/g,' '));
 let peak=0;
 const limited=()=>{let used=0;const spend=()=>{peak=Math.max(peak,++used);if(used>LIMIT)throw Error('D1_ERROR: Too many API requests by single Worker invocation.');};
  const statement=s=>({raw:s,bind:(...v)=>statement(s.bind(...v)),first:async(...v)=>{spend();return s.first(...v);},all:async()=>{spend();return s.all();},run:async()=>{spend();return s.run();}});
  return {prepare:sql=>statement(DB.prepare(sql)),batch:async list=>{spend();return DB.batch(list.map(s=>s.raw));}};};
 const jobs=Array.from({length:300},(_,i)=>({id:i+1,title:'Backend Engineer',content:description,absolute_url:'https://careers.example.test/jobs/b-'+i,location:{name:'Remote India'}}));
 let storageDown=false,external=0;const files=new Map();
 globalThis.fetch=async(input,init)=>{external++;const url=new URL(String(input?.url??input));
  if(url.hostname==='storage.fixture.test'){if(storageDown)return new Response('{}',{status:503});const key=url.searchParams.get('key');if(init.method==='PUT'){files.set(key,init.body);return Response.json({});}if(init.method==='DELETE'){files.delete(key);return Response.json({});}return files.has(key)?new Response(files.get(key)):new Response('{}',{status:404});}
  return url.hostname==='boards-api.greenhouse.io'?Response.json({jobs}):new Response('{}',{status:502});};
 let queue=[],quota=false;
 const bindings=()=>({APP_ENV:'production',APP_ORIGIN:'https://app.fixture.test',MULTI_USER:'enabled',DB:limited(),TASKS:{send:async body=>{if(quota)throw Error('daily limit exceeded');queue.push(body);}},MONGO_STORAGE_URL:'https://storage.fixture.test/api/storage',MONGO_STORAGE_SECRET:'x'.repeat(32),TELEGRAM_BOT_TOKEN:'t',TELEGRAM_CHAT_ID:'c'});
 const cron=async()=>{let work;external=0;await worker.scheduled({},bindings(),{waitUntil:p=>{work=p;}});await work;assert.ok(external<=50);};
 const consume=async()=>{let retried=false;external=0;await worker.queue({messages:[{body:queue.shift(),ack(){},retry(){retried=true;}}]},bindings());assert.equal(retried,false,'a task failed: over the query limit?');assert.ok(external<=50,'external requests '+external);};
 console.warn=()=>{};
 await cron();assert.ok(queue.some(m=>m.kind==='PRUNE_JOBS'));
 queue=queue.filter(m=>m.kind==='PRUNE_JOBS');await consume();pass(`a full scheduler sweep and the cleanup task stay within ${LIMIT} queries (peak ${peak})`);
 await DB.prepare("UPDATE job_sources SET enabled=0 WHERE id<>'greenhouse:stripe'").run();
 const count=async()=>(await DB.prepare('SELECT COUNT(*) n FROM jobs').first()).n;
 for(const down of [false,true]){
  storageDown=down;peak=0;queue=[{kind:'SYNC_FEED',source_id:'greenhouse:stripe'}];let runs=0;
  while(queue.length){assert.ok(++runs<60);queue=queue.filter(m=>m.kind==='SYNC_FEED');if(queue.length)await consume();}
  const state=await DB.prepare("SELECT cursor,last_error_code,last_completed_at FROM source_sync_state WHERE source_id='greenhouse:stripe'").first();
  assert.equal(await count(),300);assert.equal(state.cursor,null);assert.equal(state.last_error_code,null);assert.ok(state.last_completed_at);
  pass(`300 new jobs sync completely ${down?'with storage down':'with storage up'} (${runs} runs, peak ${peak} queries)`);
  await DB.batch(['job_skills','job_experience_analysis','job_matches','notifications','job_source_refs','jobs'].map(t=>DB.prepare('DELETE FROM '+t)));await DB.prepare("UPDATE source_sync_state SET last_completed_at=NULL").run();
 }
 // Queue quota used up: the scheduler alone must keep making progress from D1.
 storageDown=false;quota=true;peak=0;queue=[];await DB.batch([DB.prepare('DELETE FROM work_runtime'),DB.prepare('UPDATE source_sync_state SET queued_until=NULL')]);
 await cron();const seen=[];for(let i=0;i<20&&await count()===0;i++){await DB.prepare("UPDATE durable_work SET available_at='2000-01-01T00:00:00.000Z' WHERE state='PENDING'").run();await cron();seen.push(await count());}
 assert.ok(await count()>=20,JSON.stringify(seen));assert.equal((await DB.prepare("SELECT COUNT(*) n FROM durable_work WHERE error_code='TASK_FAILED'").first()).n,0);pass(`the scheduler drains queued work without the native queue (peak ${peak} queries)`);
 console.log(checks+' query budget checks passed.');
}finally{globalThis.fetch=original;console.warn=warn;console.log=log;await mf.dispose();}
