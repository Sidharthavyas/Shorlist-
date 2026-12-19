// One-time cleanup for job data stored before expiry existed. Production runs
// the same cleanup automatically once after deploy (server/mongo-storage.mjs).
// Dry run (default): node scripts/prune-mongo.mjs
// Apply:             node scripts/prune-mongo.mjs --apply
// Uses the ignored work/mongodb-uri.txt, like recover-job-catalog.mjs.
// Only job objects (keys under jobs/) and the public job catalog are touched;
// profile and resume files are never selected.
import fs from 'node:fs';
import {mongoDirect} from './mongo-direct.mjs';
import {pruneExpiredJobData} from '../server/job-catalog.mjs';

const apply=process.argv.includes('--apply');
const hours=Math.max(24,Math.min(168,Number(process.env.JOB_RETENTION_HOURS)||72)),retention=hours*3600000;
const cutoff=new Date(Date.now()-retention);
const client=await mongoDirect(fs.readFileSync('work/mongodb-uri.txt','utf8').trim());
const megabytes=bytes=>(bytes/1048576).toFixed(1)+' MB';
try{
 const db=client.db(process.env.MONGODB_DATABASE||'shortlist'),files=db.collection('private_files'),catalog=db.collection('job_catalog');
 const jobObjects={key:{$regex:'^jobs/'}};
 const stats=async()=>{try{const s=await db.stats();return {data:megabytes(s.dataSize),storage:megabytes(s.storageSize)};}catch{return 'unavailable';}};
 const before={
  database:await stats(),
  job_objects:await files.countDocuments(jobObjects),
  job_objects_older_than_window:await files.countDocuments({...jobObjects,updatedAt:{$lt:cutoff}}),
  profile_and_resume_files_kept:await files.countDocuments({key:{$not:/^jobs\//}}),
  catalog_rows:await catalog.countDocuments({}),
  catalog_rows_older_than_window:await catalog.countDocuments({$or:[{posted_at:{$lt:cutoff.toISOString()}},{posted_at:null,cached_at:{$lt:cutoff.toISOString()}}]})
 };
 console.log(JSON.stringify({mode:apply?'apply':'dry-run',retention_hours:hours,before},null,1));
 if(!apply){console.log('Nothing changed. Re-run with --apply to set expiry and delete old job data.');process.exit(0);}
 const result=await pruneExpiredJobData(db,retention);
 console.log(JSON.stringify({...result,after:{database:await stats(),job_objects:await files.countDocuments(jobObjects),catalog_rows:await catalog.countDocuments({})}},null,1));
}finally{await client.close();}
