// Native child only. A proof never opens the live writer or accepts HTTP input.
import * as fs from 'node:fs';
import {basename,dirname,join} from 'node:path';
import {createHash} from 'node:crypto';
import Database from 'better-sqlite3';
import {checkStorageCandidate} from './backup.js';
import {checkArticleDependencies} from './articleDependencies.js';
import {demoNews} from './demoNews.js';
import {RUNTIME_POLICY} from '../config/runtimePolicy.js';

const reject=code=>{throw Object.assign(Error(code),{code});};
const hash=data=>createHash('sha256').update(data).digest('hex');
const cap=RUNTIME_POLICY.storage.volumeBudget.batchBytes;

function readCut(db){
  const dependencies=checkArticleDependencies(db);
  if(dependencies.missing.length || dependencies.unknown.length)reject('BACKUP_SCHEMA');
  const current=db.prepare('SELECT article_id, payload_json FROM articles ORDER BY article_id LIMIT 18').all();
  if (![12,17].includes(current.length) || !current.every(row=>JSON.parse(row.payload_json).synthetic===true)) reject('BACKUP_NOT_FIXTURE');
  const rows=demoNews(db,'demo.news');
  const aliases=db.prepare('SELECT * FROM article_aliases ORDER BY alias,article_id LIMIT 64').all();
  const revisions=db.prepare('SELECT * FROM article_revisions ORDER BY article_id,revision LIMIT 20').all();
  const origins=db.prepare('SELECT * FROM article_sources ORDER BY article_id,source_id LIMIT 64').all();
  const row=db.prepare("SELECT job_id,status,job_json FROM acquisition_jobs WHERE job_id='lab-news'").get();
  const job=row && {jobId:row.job_id,status:row.status,...JSON.parse(row.job_json)};
  const resolve=db.prepare('SELECT article_id FROM article_aliases WHERE alias=? LIMIT 2');
  if(rows.length!==12 || revisions.length!==current.length+1 || aliases.length!==current.length ||
    origins.length!==current.length || !job?.lastTransition?.id || !Number.isSafeInteger(job.cursor) ||
    !aliases.every(a=>resolve.all(a.alias).length===1 && current.some(x=>x.article_id===a.article_id))) reject('BACKUP_CUT');
  return {cursor:job.cursor,receipt:job.lastTransition,publications:rows.length,revisions:revisions.length,
    aliases:aliases.length,projection:hash(JSON.stringify([rows,aliases,revisions,origins,job]))};
}

// The normal RSS profile records a replay boundary without copying any
// headline, provider URL or opaque receipt out to the manifest.
function radarCut(db) {
  const deps=checkArticleDependencies(db);
  if(deps.missing.length || deps.unknown.length)reject('BACKUP_SCHEMA');
  const counts=Object.fromEntries(db.prepare("SELECT name,records FROM storage_counts WHERE name IN ('articles','article_revisions')").raw().all());
  const meta=JSON.parse(db.prepare("SELECT value_json FROM runtime_meta WHERE key='news.meta'").pluck().get()||'{}');
  const sample=db.prepare('SELECT article_id,revision,payload_json FROM articles ORDER BY received_at DESC,article_id DESC LIMIT 16').all();
  const version=db.prepare('SELECT payload_json FROM article_revisions WHERE article_id=? AND revision=?');
  const alias=db.prepare('SELECT alias FROM article_aliases WHERE article_id=? ORDER BY alias LIMIT 4');
  const origin=db.prepare('SELECT source_id FROM article_sources WHERE article_id=? ORDER BY source_id LIMIT 4');
  const receipts=db.prepare("SELECT kind,payload_json FROM runtime_snapshots WHERE kind GLOB 'rss-canonical-feed:*' ORDER BY kind LIMIT 16").all();
  if(!Number.isSafeInteger(meta.revision) || !sample.length || !(counts.articles>=sample.length) ||
    !(counts.article_revisions>=counts.articles) || !receipts.some(r=>JSON.parse(r.payload_json).lastCommittedAt))
    reject('BACKUP_CUT');
  const rows=sample.map(row=>{
    const item=JSON.parse(row.payload_json);
    const revision=version.get(row.article_id,row.revision);
    const names=alias.all(row.article_id),sources=origin.all(row.article_id);
    if(item.synthetic || item.provider!=='rss' || !revision || !names.length || !sources.length)reject('BACKUP_CUT');
    return [row,revision,names,sources];
  });
  return {profile:'radar',cursor:meta.revision,receipt:hash(JSON.stringify(receipts)),
    publications:counts.articles,revisions:counts.article_revisions,projection:hash(JSON.stringify(rows))};
}

function fingerprint(path,maxBytes) {
  const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{
    const s=fs.fstatSync(fd);
    if(!s.isFile() || s.uid!==process.getuid() || s.size>maxBytes || s.nlink!==1 || (s.mode&0o777)!==0o600)reject('BACKUP_IDENTITY_CHANGED');
    for(const suffix of ['-shm','-wal','-journal']){
      const side=fs.lstatSync(path+suffix,{throwIfNoEntry:false});
      if(side && (!side.isFile() || side.uid!==s.uid || side.dev!==s.dev || side.nlink!==1 ||
        (suffix!=='-shm' && side.size!==0)))reject('BACKUP_JOURNAL_PRESENT');
    }
    const digest=createHash('sha256'),buffer=Buffer.alloc(64*1024);
    let offset=0;
    while(offset<s.size) {
      const n=fs.readSync(fd,buffer,0,Math.min(buffer.length,s.size-offset),offset);
      if(!n)reject('BACKUP_IDENTITY_CHANGED');
      digest.update(buffer.subarray(0,n));offset+=n;
    }
    return {ino:s.ino,dev:s.dev,bytes:s.size,sha256:digest.digest('hex')};
  }finally{fs.closeSync(fd);}
}

export function verifyImage(filename,input,restore) {
  const directory=dirname(filename);
  const fd=fs.openSync(directory,fs.constants.O_DIRECTORY|fs.constants.O_NOFOLLOW);
  try {
    const base='/proc/self/fd/'+fd;
    const owner=fs.fstatSync(fd);
    if(owner.dev!==input.dev || owner.ino!==input.ino || fs.realpathSync(base)!==directory)reject('BACKUP_IDENTITY_CHANGED');
    let path=join(base,basename(filename));
    const maxBytes=input.radar?input.maxBytes:cap;
    if(!Number.isSafeInteger(maxBytes) || maxBytes<=0 || maxBytes>RUNTIME_POLICY.storage.volumeBudget.SSD.quotaBytes)
      reject('BACKUP_SIZE');
    const first=fingerprint(path,maxBytes);
    if(first.dev!==owner.dev)reject('BACKUP_IDENTITY_CHANGED');
    if(input.sha256 && input.sha256!==first.sha256)reject('BACKUP_HASH');
    if(restore){
      if(!input.sha256 || !/^[a-f0-9]{32}\.restore$/.test(input.name))reject('BACKUP_IDENTITY_CHANGED');
      const target=join(base,input.name);
      for(const suffix of ['','-shm','-wal','-journal']) if(fs.lstatSync(target+suffix,{throwIfNoEntry:false}))reject('EEXIST');
      // Only a sealed standalone image. Active SQLite uses db.backup.
      fs.copyFileSync(path,target,fs.constants.COPYFILE_EXCL);
      const output=fs.openSync(target,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
      try{fs.fsyncSync(output);}finally{fs.closeSync(output);}
      fs.fsyncSync(fd);
      path=target;
    }
    const checks=['integrity','foreign-keys'];
    const proofs=checks.map(unit=>checkStorageCandidate(path,unit));
    if(proofs.some(p=>!p.results[0].complete || JSON.stringify(p.identity)!==JSON.stringify(proofs[0].identity)))reject('BACKUP_CHECK_FAILED');
    const db=new Database(path,{readonly:true,fileMustExist:true,timeout:250});
    let cut;
    try{db.pragma('query_only=ON');cut=db.transaction(()=>input.radar?radarCut(db):readCut(db)).deferred();}
    finally{db.close();}
    const last=fingerprint(path,maxBytes);
    if(first.sha256!==last.sha256 || first.bytes!==last.bytes || last.dev!==owner.dev ||
      !restore && last.ino!==first.ino)reject('BACKUP_IDENTITY_CHANGED');
    // A verified, isolated trial restore can be discarded. Never remove a
    // published generation. Unknown auxiliaries or a changed inode fail closed.
    if(input.radar && restore){
      const files=[];
      for(const suffix of ['-shm','-wal','']){
        const stat=fs.lstatSync(path+suffix,{throwIfNoEntry:false});
        if(!stat && suffix)continue;
        if(!stat?.isFile() || stat.uid!==owner.uid || stat.dev!==owner.dev || stat.nlink!==1 ||
          (!suffix && stat.ino!==last.ino) || (suffix==='-wal' && stat.size))reject('BACKUP_IDENTITY_CHANGED');
        files.push(path+suffix);
      }
      for(const file of files)fs.unlinkSync(file);
      fs.fsyncSync(fd);
    }
    return {schema:proofs[0].migrationVersion,checks,bytes:last.bytes,sha256:last.sha256,cut};
  } finally {fs.closeSync(fd);}
}
