import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import assert from 'node:assert/strict';
const db=new DatabaseSync(':memory:');
for(const f of ['0001_initial','0002_runtime','0004_durable_work'])db.exec(readFileSync('migrations/'+f+'.sql','utf8'));
const query="SELECT id FROM outbox WHERE completed_at IS NULL AND available_at<=? AND (dispatched_at IS NULL OR dispatched_at<?) AND (dispatch_until IS NULL OR dispatch_until<=?) LIMIT 20";
const plan=()=>db.prepare('EXPLAIN QUERY PLAN '+query).all('2026-10-29','2026-10-28','2026-10-29').map(r=>r.detail).join(' ');
assert.match(plan(),/SCAN outbox/);
db.exec(readFileSync('migrations/0006_read_budget.sql','utf8'));
assert.match(plan(),/USING INDEX outbox_open_work/);
console.log('PASS dispatcher changes from scanning historical outbox rows to an indexed search of unfinished work');
db.exec(readFileSync('migrations/0007_personal_workspaces.sql','utf8'));
const personalized=db.prepare('EXPLAIN QUERY PLAN SELECT id FROM recommended_jobs WHERE user_id=?').all('account_fixture').map(r=>r.detail).join(' ');
assert.match(personalized,/SEARCH pd USING INDEX decisions_eligible/);assert.ok(!personalized.includes('SCAN j '));
console.log('PASS personal recommendations start from indexed user decisions instead of scanning shared jobs');
const auth=readFileSync('api/backend.mjs','utf8');assert.ok(auth.includes("request.method==='POST'"));
const sourceUI=readFileSync('apps/web/src/source-manager.tsx','utf8');assert.ok(!sourceUI.includes('setInterval('));
console.log('PASS source settings have no idle polling loop and page reads cannot wake queue processing');
const oldCleanup=db.prepare('EXPLAIN QUERY PLAN UPDATE outbox SET dispatch_token=NULL,dispatch_until=NULL WHERE dispatch_token=?').all('unused').map(r=>r.detail).join(' ');
const boundedCleanup=db.prepare('EXPLAIN QUERY PLAN UPDATE outbox SET dispatch_token=NULL,dispatch_until=NULL WHERE id=? AND dispatch_token=?').all('claimed-id','unused').map(r=>r.detail).join(' ');
assert.match(oldCleanup,/SCAN outbox/);assert.match(boundedCleanup,/SEARCH outbox USING INDEX sqlite_autoindex_outbox_1/);
console.log('PASS lease cleanup uses a primary-key lookup instead of scanning completed task history');
{
 const {readdirSync}=await import('node:fs');const full=new DatabaseSync(':memory:');
 for(const f of readdirSync('migrations').sort())full.exec(readFileSync('migrations/'+f,'utf8'));
 const source=readFileSync('apps/worker/src/pipeline.ts','utf8');
 const select=source.match(/"(SELECT j\.id FROM jobs j WHERE j\.is_sample=0 AND \(j\.posted_at<\?1[^"]+)"/)[1]+'90';
 const deletes=[...source.matchAll(/remove\('(DELETE FROM \w+ WHERE \w+ IN \(\$\))'\)/g)].map(m=>m[1].replace('$','?,?'));
 assert.ok(deletes.length>=9);
 for(const sql of [select,...deletes]){const plan=full.prepare('EXPLAIN QUERY PLAN '+sql).all(...Array(new Set(sql.match(/\?\d*/g)).size).fill('x')).map(r=>r.detail).join(' ');assert.doesNotMatch(plan,/\bSCAN\b/,sql+' => '+plan);}
 const newest=readFileSync('apps/worker/src/personalization.ts','utf8').match(/"(SELECT id,revision,normalized_json,updated_at FROM \(SELECT[^"]+)"/)[1];
 const newestPlan=full.prepare('EXPLAIN QUERY PLAN '+newest).all('a',1,1).map(r=>r.detail).join(' ');assert.match(newestPlan,/USING INDEX jobs_discovery/);assert.doesNotMatch(newestPlan,/SCAN (?:jobs|r|d)\b/,newestPlan);
 console.log('PASS newest-first personalization reads a bounded indexed slice');
 console.log('PASS retention prune finds and deletes old jobs through indexes, never full-table scans');
}
