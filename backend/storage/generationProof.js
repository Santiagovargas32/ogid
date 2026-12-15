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

function fingerprint(path) {
  const fd=fs.openSync(path,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try{
    const s=fs.fstatSync(fd);
    if(!s.isFile() || s.uid!==process.getuid() || s.size>cap || s.nlink!==1 || (s.mode&0o777)!==0o600)reject('BACKUP_IDENTITY_CHANGED');
    for(const suffix of ['-shm','-wal','-journal']){
      const side=fs.lstatSync(path+suffix,{throwIfNoEntry:false});
      if(side && (!side.isFile() || side.uid!==s.uid || side.dev!==s.dev || side.nlink!==1))reject('BACKUP_JOURNAL_PRESENT');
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
    const first=fingerprint(path);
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
    try{db.pragma('query_only=ON');cut=db.transaction(()=>readCut(db)).deferred();}
    finally{db.close();}
    const last=fingerprint(path);
    if(first.sha256!==last.sha256 || first.bytes!==last.bytes || last.dev!==owner.dev ||
      !restore && last.ino!==first.ino)reject('BACKUP_IDENTITY_CHANGED');
    return {schema:proofs[0].migrationVersion,checks,bytes:last.bytes,sha256:last.sha256,cut};
  } finally {fs.closeSync(fd);}
}
