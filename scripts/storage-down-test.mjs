// Private storage (MongoDB behind Vercel) can be full or offline. Job discovery
// lives in D1 and must keep working; only the public snapshot copies are skipped.
import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
let storageCalls=0,down=true;const stored=new Map();
const description='0-2 years of professional experience. Build Python FastAPI backend services.';
const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:readFileSync('work/worker-build/index.js','utf8'),compatibilityDate:'2026-10-23',d1Databases:['DB'],queueProducers:{TASKS:'storage'},queueConsumers:{storage:{maxBatchSize:1,maxBatchTimeout:0,maxRetries:0}},bindings:{APP_ENV:'local',APP_ORIGIN:'http://127.0.0.1:5173',MONGO_STORAGE_URL:'https://storage.fixture.test/api/storage',MONGO_STORAGE_SECRET:'x'.repeat(32)},serviceBindings:{ASSETS:()=>new Response('assets')},outboundService:async request=>{
 const url=new URL(request.url);
 if(url.hostname==='storage.fixture.test'){
  storageCalls++;const key=url.searchParams.get('key');
  if(down)return Response.json({error:'Private file storage is temporarily unavailable.',code:'MONGODB_UNAVAILABLE'},{status:503});
  if(request.method==='PUT'){stored.set(key,await request.arrayBuffer());return Response.json({ok:true});}
  if(request.method==='DELETE'){stored.delete(key);return Response.json({ok:true});}
  return stored.has(key)?new Response(stored.get(key)):new Response('{}',{status:404});
 }
 if(url.hostname==='boards-api.greenhouse.io')return Response.json({jobs:[{id:'broken'},...Array.from({length:200},(_,i)=>({id:i+1,title:'Backend Engineer',content:description,absolute_url:'https://careers.example.test/jobs/s-'+i,location:{name:'Remote India'}}))]});
 return new Response('Unexpected',{status:502});
}}));
let checks=0;const pass=name=>{checks++;console.log('PASS '+name);};
async function request(path,method='GET',body){const r=await mf.dispatchFetch('http://localhost/api/v1'+path,{method,headers:{Origin:'http://127.0.0.1:5173','Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});return {status:r.status,...await r.json()};}
try{
 const db=await mf.getD1Database('DB');for(const f of ['migrations/0001_initial.sql','migrations/0002_runtime.sql','migrations/0004_durable_work.sql'])await db.exec(readFileSync(f,'utf8').replace(/--[^\n]*/g,'').replace(/\r?\n/g,' '));
 const state=()=>db.prepare("SELECT cursor,last_completed_at,last_error_code,lease_token FROM source_sync_state WHERE source_id='greenhouse:stripe'").first();
 const sync=async()=>{await request('/sources/greenhouse:stripe/sync','POST');let row;for(let i=0;i<200;i++){row=await state();if(!row.lease_token&&(row.last_error_code||row.last_completed_at&&!row.cursor))break;await new Promise(r=>setTimeout(r,100));}return row;};
 await request('/sources');
 // A page cached before the outage: its cursor must not strand the source.
 await db.prepare("UPDATE source_sync_state SET cursor=?,counters_json='{}' WHERE source_id='greenhouse:stripe'").bind(JSON.stringify({pageKey:'jobs/feeds/old.json',offset:0,upstream:null,v:2})).run();
 assert.equal((await sync()).last_error_code,'PAGE_CACHE_MISSING');assert.equal((await state()).cursor,null);pass('an unreadable page cache restarts the source instead of stranding it');
 await db.prepare("UPDATE source_sync_state SET next_retry_at=NULL,last_error_code=NULL WHERE source_id='greenhouse:stripe'").run();
 const before=storageCalls,row=await sync();
 assert.equal(row.last_error_code,null,JSON.stringify(row));
 assert.equal((await db.prepare('SELECT COUNT(*) n FROM jobs').first()).n,200);assert.equal((await request('/jobs')).meta.total,200);pass('every job is stored and shown in Discover while private storage is unavailable');
 assert.equal(storageCalls-before,Math.ceil(200/24));pass('a run stops calling failed storage after the first error');
 down=false;await db.batch([db.prepare("UPDATE jobs SET last_verified_at='2000-01-01T00:00:00.000Z'"),db.prepare("UPDATE source_sync_state SET last_completed_at='2000-01-01T00:00:00.000Z' WHERE source_id='greenhouse:stripe'")]);
 await request('/sources/greenhouse:stripe/sync','POST');
 for(let i=0;i<200&&[...stored.keys()].filter(k=>k.startsWith('jobs/snapshots/')).length<200;i++)await new Promise(r=>setTimeout(r,100));
 assert.equal([...stored.keys()].filter(k=>k.startsWith('jobs/snapshots/')).length,200);pass('missing snapshots are uploaded once storage recovers');
 console.log(checks+' storage outage checks passed.');
}finally{await mf.dispose();}
