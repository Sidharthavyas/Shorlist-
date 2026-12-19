import {Miniflare,convertV4MiniflareOptions} from 'miniflare';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {pruneJobs} from '../work/runtime/apps/worker/src/pipeline.js';
import {staleJob,jobExpiry} from '../work/runtime/apps/worker/src/store.js';
const mf=new Miniflare(convertV4MiniflareOptions({modules:true,script:'export default {fetch(){return new Response("test")}}',compatibilityDate:'2026-10-23',d1Databases:['DB']}));
let checks=0;const pass=name=>{checks++;console.log('PASS '+name);};
const ago=hours=>new Date(Date.now()-hours*3600000).toISOString();
try{
 const DB=await mf.getD1Database('DB');for(const file of ['migrations/0001_initial.sql','migrations/0002_runtime.sql','migrations/0004_durable_work.sql','seed.sql'])await DB.exec(readFileSync(file,'utf8').replace(/--[^\n]*/g,'').replace(/\r?\n/g,' '));
 const env={DB};
 assert.equal(staleJob(env,{posted_at:ago(80)}),true);assert.equal(staleJob(env,{posted_at:ago(10)}),false);assert.equal(staleJob(env,{posted_at:null}),false);
 assert.equal(staleJob({...env,JOB_RETENTION_HOURS:'96'},{posted_at:ago(80)}),false);
 assert.ok(Date.parse(jobExpiry(env,{posted_at:ago(80)}))>Date.now());pass('freshness window defaults to 72 hours, is configurable and never expires a write immediately');
 const copy=async(id,posted,seen)=>{await DB.prepare("INSERT INTO jobs SELECT ?1,company_id,company,title,normalized_title,description,requirements_json,location,remote_type,allowed_countries_json,location_status,location_reason,role_status,role_reason,experience_status,experience_min,experience_max,job_url,apply_url,canonical_apply_url,fingerprint,salary_json,employment_type,seniority,availability,?2,first_seen_at,?3,last_verified_at,closed_at,content_hash,revision,decision_settings_revision,created_at,updated_at,normalized_json,0 FROM jobs WHERE id='sample-1'").bind(id,posted,seen).run();
  await DB.batch([DB.prepare("INSERT INTO job_source_refs(id,job_id,source_id,external_id,source_url,snapshot_key,content_hash,first_seen_at,last_seen_at) VALUES(?1,?1,'freehire',?1,'https://example.test','k','h',?2,?2)").bind(id,seen),DB.prepare("INSERT INTO job_skills(job_id,skill,requirement_type,evidence) VALUES(?,'React','MENTIONED','e')").bind(id),DB.prepare("INSERT INTO job_matches(user_id,job_id,score,breakdown_json,analysis_json,profile_revision,settings_revision,job_revision,engine_version,created_at) VALUES('primary-owner',?,80,'{}','{}',1,1,1,'x',?)").bind(id,seen)]);};
 await copy('old-free',ago(100),ago(1));await copy('old-applied',ago(100),ago(1));await copy('old-saved',ago(100),ago(1));await copy('fresh',ago(5),ago(1));await copy('undated-listed',null,ago(10));await copy('undated-gone',null,ago(100));
 await DB.prepare("INSERT INTO applications(id,user_id,job_id,apply_url,status,transition_actor,transition_reason,transition_event_key,created_at,updated_at) VALUES('a1','primary-owner','old-applied','','APPLIED','owner','t','e1',?,?)").bind(ago(1),ago(1)).run();
 await DB.prepare("INSERT INTO job_dispositions(user_id,job_id,status,updated_at) VALUES('primary-owner','old-saved','SAVED',?)").bind(ago(1)).run();
 const removed=await pruneJobs(env);
 const left=(await DB.prepare("SELECT id FROM jobs WHERE id IN ('old-free','old-applied','old-saved','fresh','undated-listed','undated-gone') ORDER BY id").all()).results.map(r=>r.id);
 assert.deepEqual(left,['fresh','old-applied','old-saved','undated-listed']);assert.equal(removed,2);pass('old unreferenced listings are pruned; applied, saved, fresh and still-listed undated jobs stay');
 for(const table of ['job_source_refs','job_skills','job_matches'])assert.equal((await DB.prepare(`SELECT COUNT(*) n FROM ${table} WHERE job_id IN ('old-free','undated-gone')`).first()).n,0,table);
 assert.ok((await DB.prepare("SELECT COUNT(*) n FROM jobs WHERE is_sample=1").first()).n>0);pass('dependent rows go with pruned jobs and sample rows are untouched');
 assert.equal(await pruneJobs(env),0);pass('a second prune is a no-op');
 console.log(`${checks} retention checks passed.`);
}finally{await mf.dispose();}
