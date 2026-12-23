import {MongoClient} from 'mongodb';
import {accountSession} from './accounts.mjs';
let connection,indexes;
// Listings older than this are not worth applying to. MongoDB's TTL monitor
// deletes documents once expiresAt passes, so retention costs no app compute.
export const retentionMs=()=>Math.max(24,Math.min(168,Number(process.env.JOB_RETENTION_HOURS)||72))*3600000;
export async function catalogCollection(){
 if(!process.env.MONGODB_URI)throw Error('MONGODB_NOT_CONFIGURED');
 connection??=new MongoClient(process.env.MONGODB_URI,{maxPoolSize:5,serverSelectionTimeoutMS:8000,connectTimeoutMS:8000}).connect().catch(error=>{connection=undefined;throw error;});
 const collection=(await connection).db(process.env.MONGODB_DATABASE||'shortlist').collection('job_catalog');
 indexes??=Promise.all([collection.createIndex({experience_status:1,role_status:1,location_status:1,cached_at:-1,id:1}),collection.createIndex({source:1,cached_at:-1}),collection.createIndex({id:1},{unique:true}),collection.createIndex({expiresAt:1},{expireAfterSeconds:0})]).catch(error=>{console.warn(JSON.stringify({event:'catalog_index_error',code:error?.code??null}));});await indexes;return collection;
}
export async function mirrorCatalog(row,collection){
 if(!row||row.source==='manual'||row.is_sample!==0||!/^[-a-f0-9]{36}$/i.test(row.id??'')||typeof row.description!=='string'||!/^https?:\/\//.test(row.job_url??''))return false;
 const cachedAt=row.cached_at??new Date().toISOString(),posted=Date.parse(row.posted_at??''),expiresAt=new Date((Number.isFinite(posted)?posted:Date.parse(cachedAt))+retentionMs());
 if(expiresAt.getTime()<=Date.now()){await collection.deleteOne({_id:row.id});return false;}
 const saved={...row,catalog_read_only:true,cached_at:cachedAt,expiresAt,match_score:null,raw_score:null,score:null,analysis_json:null,disposition:null};
 try{await collection.updateOne({_id:row.id,$or:[{revision:{$lte:row.revision}},{revision:{$exists:false}}]},{$set:saved},{upsert:true});}catch(error){if(error.code!==11000)throw error;}
 return true;
}
export async function catalogRequest(request,getCollection=catalogCollection,sessionFor=accountSession){
 const u=new URL(request.url);if(request.method!=='GET'||!/^\/api\/v1\/jobs(?:\/[^/]+)?$/.test(u.pathname)||!process.env.MONGODB_URI)return null;
 const session=await sessionFor(request);if(!session)return null;
 const view=u.searchParams.get('view')||'discover';if(!['discover','review'].includes(view)||Number(u.searchParams.get('min_score')||0)>0)return null;
 const reply=(data,status=200)=>Response.json(data,{status,headers:{'Cache-Control':'private, no-store','X-Shortlist-Catalog':'mongodb'}});
 try{
  const collection=await getCollection(),id=u.pathname.match(/^\/api\/v1\/jobs\/([^/]+)$/)?.[1];
  const meta={catalog_backend:'mongodb',cached_public_catalog:true,personalized:false,message:'Showing cached public listings with standard 0–2-year remote filters, ordered by when they were last stored. Personal scores, saved jobs and resume actions are temporarily unavailable. Check the original listing before applying.'};
  if(id){const row=await collection.findOne({id,source:{$ne:'manual'},is_sample:0},{projection:{_id:0}});return row?reply({data:{...row,source_refs:[{source_id:row.source,source_url:row.job_url}]},meta}):null;}
  const limit=Number(u.searchParams.get('limit')||40),offset=Number(u.searchParams.get('offset')||0),q=u.searchParams.get('q')||'',source=u.searchParams.get('source')||'',remote=u.searchParams.get('remote_type')||'',days=Number(u.searchParams.get('days')||0);
  if(!Number.isInteger(limit)||limit<1||limit>100||!Number.isInteger(offset)||offset<0||offset>100000||q.length>200||source.length>130||remote.length>40||!Number.isFinite(days)||days<0||days>365)return reply({error:{code:'INVALID_INPUT',message:'Check the job filters.'}},400);
  const conditions=[{is_sample:0,source:{$ne:'manual'},availability:'OPEN',role_status:'ELIGIBLE',$or:[{expiresAt:{$gt:new Date()}},{expiresAt:{$exists:false},cached_at:{$gte:new Date(Date.now()-retentionMs()).toISOString()}}]}];
  conditions.push(view==='review'?{$and:[{experience_status:{$ne:'NOT_ELIGIBLE'}},{location_status:{$ne:'INCOMPATIBLE'}},{$or:[{experience_status:'REVIEW_REQUIRED'},{location_status:'REVIEW_REQUIRED'}]}]}:{experience_status:'ELIGIBLE',location_status:'COMPATIBLE'});
  if(source)conditions.push({source});if(remote)conditions.push({remote_type:remote});if(days)conditions.push({first_seen_at:{$gte:new Date(Date.now()-days*86400000).toISOString()}});
  for(const word of q.split(/\s+/).filter(Boolean)){const regex=word.replace(/[.*+?^${}()|[\]\\]/g,'\\$&');conditions.push({$or:['title','company','description','location'].map(key=>({[key]:{$regex:regex,$options:'i'}}))});}
  const filter={$and:conditions},[total,data]=await Promise.all([collection.countDocuments(filter),collection.find(filter,{projection:{_id:0}}).sort({cached_at:-1,id:1}).skip(offset).limit(limit).toArray()]);
  // An uninitialized catalog must not turn a healthy D1 result into an empty list.
  if(!total&&!await collection.findOne({is_sample:0},{projection:{_id:1}}))return null;
  return reply({data,meta:{...meta,total,limit,offset,sort_applied:'recent'}});
 }catch{console.warn(JSON.stringify({event:'public_catalog_unavailable'}));return null;}
}
// Removes job data stored before expiry existed and stamps an expiry on the
// rest. Idempotent. Touches only private_files keys under jobs/ and the public
// job_catalog; accounts, profile and resume files are never selected.
export async function pruneExpiredJobData(db,retention=retentionMs()){
 const files=db.collection('private_files'),catalog=db.collection('job_catalog'),now=new Date(),cutoff=new Date(now.getTime()-retention),iso=cutoff.toISOString(),jobs={key:{$regex:'^jobs/'}},unstamped={expiresAt:{$exists:false}};
 const deleted={files:0,catalog:0},stamped={files:0,catalog:0};
 deleted.files+=(await files.deleteMany({...jobs,...unstamped,$or:[{updatedAt:{$lt:cutoff}},{updatedAt:{$exists:false}}]})).deletedCount;

 deleted.catalog+=(await catalog.deleteMany({...unstamped,$or:[{posted_at:{$type:'string',$lt:iso}},{posted_at:{$in:[null,'']},$or:[{cached_at:{$lt:iso}},{cached_at:{$exists:false}}]}]})).deletedCount;
 deleted.files+=(await files.deleteMany({...jobs,expiresAt:{$lte:now}})).deletedCount;
 deleted.catalog+=(await catalog.deleteMany({expiresAt:{$lte:now}})).deletedCount;
 // Every deletion comes first: a full database can refuse updates and indexes.
 stamped.files+=(await files.updateMany({...jobs,...unstamped},[{$set:{expiresAt:{$add:['$updatedAt',retention]}}}])).modifiedCount;
 stamped.catalog+=(await catalog.updateMany(unstamped,[{$set:{expiresAt:{$add:[{$ifNull:[{$dateFromString:{dateString:'$posted_at',onError:null,onNull:null}},{$dateFromString:{dateString:'$cached_at',onError:'$$NOW',onNull:'$$NOW'}}]},retention]}}}])).modifiedCount;
 deleted.catalog+=(await catalog.deleteMany({expiresAt:{$lte:now}})).deletedCount;
 await Promise.all([files.createIndex({expiresAt:1},{expireAfterSeconds:0}),catalog.createIndex({expiresAt:1},{expireAfterSeconds:0})]);
 return {retention_hours:retention/3600000,deleted,stamped};
}
// Runs pruneExpiredJobData once per database (per retention setting) and
// records completion, so later cold starts cost a single indexed lookup.
export async function pruneOnce(db,retention=retentionMs()){
 const marks=db.collection('maintenance'),_id=`job-retention-${retention/3600000}h`;
 if(await marks.findOne({_id}))return null;
 const result=await pruneExpiredJobData(db,retention);
 await marks.updateOne({_id},{$set:{...result,completed_at:new Date()}},{upsert:true});
 console.log(JSON.stringify({event:'job_retention_cleanup',...result}));
 return result;
}
