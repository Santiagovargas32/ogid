import * as fs from 'node:fs';
import {dirname, join, resolve, sep} from 'node:path';
import {parentPort, workerData} from 'node:worker_threads';

const invalid = reason => { throw Object.assign(Error(reason), {reason}); };
const decode = s => s.replace(/\\([0-7]{3})/g, (_, oct) => String.fromCharCode(parseInt(oct,8)));
const within = (dir,path) => path===dir || path.startsWith(dir==='/' ? '/' : dir+sep);

// fdinfo resolves overmounts at the same path too. Do not select a parent by
// substring or assume that /home has the permissions of a nested bind mount.
export function effectiveMount(text, path, id) {
  const rows = text.trim().split('\n').map(line => {
    const f=line.split(' '), index=f.indexOf('-');
    return {id:f[0],device:f[2],root:decode(f[3]),target:decode(f[4]),
      writable:f[5].split(',').includes('rw') && f[index+3]?.split(',').includes('rw'),
      type:f[index+1],source:f[index+2]};
  }).filter(m=>within(m.target,path)).sort((a,b)=>b.target.length-a.target.length);
  const selected=id ? rows.find(r=>r.id===id) : rows[0];
  if(!selected || rows[0].target.length!==selected.target.length) invalid('mount-changed');
  return selected;
}

function ancestor(path,io) {
  for (;;) {
    const st=io.lstatSync(path,{throwIfNoEntry:false});
    if(st) {
      if(st.isSymbolicLink() || io.realpathSync(path)!==path) invalid('symlink');
      return {path,st};
    }
    if(path==='/') invalid('missing');
    path=dirname(path);
  }
}

function inspect(path,io) {
  const {path:existing,st}=ancestor(path,io);
  const fd=io.openSync(existing,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
  try {
    const id=/^mnt_id:\s+(\d+)/m.exec(io.readFileSync('/proc/self/fdinfo/'+fd,'utf8'))?.[1];
    if(!id || io.fstatSync(fd).dev!==st.dev) invalid('mount-changed');
    const m=effectiveMount(io.readFileSync('/proc/self/mountinfo','utf8'),existing,id);
    let writable=m.writable;
    try { io.accessSync(existing,fs.constants.W_OK|fs.constants.X_OK); } catch { writable=false; }
    const s=io.statfsSync(existing);
    return {...m,dev:st.dev,writable,availableBytes:s.bavail*s.bsize,
      capacityBytes:s.blocks*s.bsize,freeInodes:s.files>0?s.ffree:null};
  } finally {io.closeSync(fd);}
}

// Count the SQLite image once (indexes included). On CoW filesystems block
// counts are allocation hints, not a promise of exclusive or reclaimable bytes.
export function sampleVolume({role,databasePath,mount,directory},io=fs) {
  const started=performance.now(), sampledAt=Date.now();
  const archive=role==='HDD';
  const base=archive?resolve(mount,directory):dirname(databasePath);
  if(archive && (!within(mount,base)||base===mount)) invalid('wrong-mount');
  const volume=inspect(base,io);
  if(archive && (volume.target!==mount || volume.root!=='/' || volume.dev===io.statSync('/').dev)) invalid('wrong-mount');
  if(!archive && mount && within(mount,base)) invalid('wrong-mount');
  const files=new Set();
  let logicalBytes=0,allocatedBytes=0,usedBytes=0,walBytes=0,entries=0;
  function account(file,depth=0) {
    if(++entries>256 || depth>4) invalid('inventory-limit');
    const s=io.lstatSync(file,{throwIfNoEntry:false});
    if(!s)return;
    if(s.isSymbolicLink() || s.dev!==volume.dev)invalid('wrong-mount');
    if(s.isDirectory() && archive) {
      const dir=io.opendirSync(file);
      try { for(let item;(item=dir.readSync());)account(join(file,item.name),depth+1); }
      finally {dir.closeSync();}
      return;
    }
    if(!s.isFile())invalid('invalid-file');
    if(!archive)try{io.accessSync(file,fs.constants.W_OK);}catch{volume.writable=false;}
    if(files.has(s.ino))return;
    files.add(s.ino);
    logicalBytes+=s.size;
    allocatedBytes+=s.blocks*512;
    usedBytes+=Math.max(s.size,s.blocks*512);
    if(file===databasePath+'-wal')walBytes=s.size;
  }
  if(archive)account(base);
  else for(const suffix of ['','-wal','-shm','-journal'])account(databasePath+suffix);
  const source=volume.source.split('/').at(-1);
  const counters=io.readFileSync('/proc/diskstats','utf8').trim().split('\n')
    .map(line=>line.trim().split(/\s+/)).find(row=>row[2]===source);
  const deviceQueue=counters?Number(counters[11]):null;
  return {sampledAt,deviceQueue,dev:volume.dev,device:volume.source,identity:[volume.id,volume.device,volume.root,volume.dev].join(':'),
    type:volume.type,writable:volume.writable,freeInodes:volume.freeInodes,
    capacityBytes:volume.capacityBytes,availableBytes:volume.availableBytes,
    logicalBytes,allocatedBytes,usedBytes,walBytes,durationMs:performance.now()-started};
}

if(workerData?.volumeProbe)parentPort.on('message',()=>{
  try {parentPort.postMessage(sampleVolume(workerData.volumeProbe));}
  catch(error){parentPort.postMessage({reason:error.reason || (error.code==='EACCES'?'permission':'probe-failed')});}
});
