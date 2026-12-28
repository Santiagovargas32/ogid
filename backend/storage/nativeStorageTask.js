import Database from 'better-sqlite3';
import {storageOperationContract} from '../contracts/storageOperations.js';

// No query strings or paths from HTTP. The parent chooses a fixed operation.
async function execute({databasePath,operation,input,requestId,configuration,targetDev}) {
  if(operation==='lab.proof'||operation==='lab.restore'){
    const {verifyImage}=await import('./generationProof.js');
    return verifyImage(databasePath,input,operation==='lab.restore');
  }
  if(operation==='file.inspect'){
    const {readDatabaseDiagnostics}=await import('./diagnostics.js');
    const {statSync}=await import('node:fs');
    const db=new Database(databasePath,{readonly:true,fileMustExist:true,timeout:1500});
    try {
      db.pragma('query_only=ON');
      db.pragma('temp_store=MEMORY');
      return {databaseBytes:statSync(databasePath).size,
        walBytes:statSync(databasePath+'-wal',{throwIfNoEntry:false})?.size??0,
        ...readDatabaseDiagnostics(db,{includeResearchBytes:input.full===true})};
    } finally {db.close();}
  }
  if(operation==='file.inputs'){
    const {lstatSync,readFileSync,realpathSync}=await import('node:fs');
    const {resolve}=await import('node:path');
    const files=new Map(),paths=input.paths??{};
    let count=0,remaining=16*2**20;
    function inspect(name){
      if(!name)return;
      if(++count>1024)throw Error('Legacy inventory too large');
      const s=lstatSync(name,{throwIfNoEntry:false});
      if(s && realpathSync(name)!==resolve(name))throw Error('Indirect legacy input');
      return s;
    }
    function add(name){
      const s=inspect(name);
      if(!s||files.has(name))return;
      if(!s.isFile()||s.size>remaining)throw Error('Legacy input exceeds batch');
      const body=readFileSync(name);
      if(body.length!==s.size)throw Error('Legacy input changed');
      files.set(name,body.toString('utf8'));remaining-=s.size;
    }
    add(paths.news);
    return {files};
  }
  if(operation==='file.measure'){
    const {lstatSync,realpathSync,statSync}=await import('node:fs');
    const {dirname}=await import('node:path');
    const file=lstatSync(databasePath);
    if(!file.isFile()||realpathSync(databasePath)!==databasePath)throw Error('Invalid source');
    const wal=lstatSync(databasePath+'-wal',{throwIfNoEntry:false});
    if(wal && !wal.isFile())throw Error('Invalid journal');
    let destination=dirname(input.destination||databasePath);
    while(!lstatSync(destination,{throwIfNoEntry:false}))destination=dirname(destination);
    if(realpathSync(destination)!==destination)throw Error('Invalid destination');
    return {sourceDevice:file.dev,...(input.lab?{sourceIno:file.ino}:{}),targetDevice:statSync(destination).dev,bytes:file.size+(wal?.size??0)};
  }
  if(operation==='file.check'){
    const {checkStorageCandidate}=await import('./backup.js');
    return checkStorageCandidate(databasePath,input.unit);
  }
  if(operation==='file.copy'){
    const {captureStorageCandidate,createStorageBackup}=await import('./backup.js');
    const copy=input.capture?captureStorageCandidate:createStorageBackup;
    if(targetDev==null)return copy(databasePath,input.destination);
    // Pin the verified filesystem across mkdir and publication. A detached
    // archive mount must never turn a missing directory into a root-disk copy.
    const {closeSync,constants,fstatSync,lstatSync,openSync,realpathSync}=await import('node:fs');
    const {dirname,join,relative}=await import('node:path');
    let parent=dirname(input.destination);
    while(!lstatSync(parent,{throwIfNoEntry:false}))parent=dirname(parent);
    const fd=openSync(parent,constants.O_DIRECTORY|constants.O_NOFOLLOW);
    try{
      if(fstatSync(fd).dev!==targetDev||realpathSync('/proc/self/fd/'+fd)!==parent)throw Error('Destination changed');
      let pace,steps=0,restarts=0,pages=0,last;
      if(input.lab){
        const {RUNTIME_POLICY}=await import('../config/runtimePolicy.js');
        const {pagesPerStep,stepDelayMs}=RUNTIME_POLICY.storage.generationLab;
        const active=lstatSync(databasePath);
        if(!active.isFile() || active.ino!==input.sourceIno || active.dev!==input.sourceDev ||
          realpathSync(databasePath)!==databasePath)throw Error('Source changed');
        if(fstatSync(fd).ino!==input.directoryIno || parent!==dirname(input.destination))throw Error('Destination changed');
        // Only this disposable child waits. Parent cancellation still kills
        // and reaps it if pressure, identity or the absolute deadline changes.
        const cell=new Int32Array(new SharedArrayBuffer(4));
        pace=({totalPages,remainingPages},pageBytes)=>{
          if(totalPages*pageBytes>input.maxBytes)throw Object.assign(Error('Lab image too large'),{code:'EFBIG'});
          if(last!==undefined && remainingPages>last)restarts++;
          last=remainingPages;
          pages=totalPages;
          steps++;
          Atomics.wait(cell,0,0,stepDelayMs);
          return pagesPerStep;
        };
      }
      const result=await copy(databasePath,join('/proc/self/fd/'+fd,relative(parent,input.destination)),pace);
      if(pace)result.progress={steps,restarts,pages};
      return {...result,destination:input.destination};
    }finally{closeSync(fd);}
  }
  if(operation==='file.legacyBackup'||operation==='file.legacyVerify'){
    const {backupLegacy,verifyLegacyBackup}=await import('./legacyBackup.js');
    return operation==='file.legacyBackup'?backupLegacy(input.paths,input.directory,input.maxBytes):verifyLegacyBackup(input.manifest);
  }
  const contract=storageOperationContract(operation,input);
  if(!contract.pureRead)throw Error('Read-only operation required');
  const db=new Database(databasePath,{readonly:true,fileMustExist:true,timeout:250});
  try {
    db.pragma('query_only=ON');
    db.pragma('temp_store=MEMORY');
    db.pragma('cache_size=-8192');
    if(operation==='storage.verify'){
      return db.transaction(()=>({integrity:db.pragma('integrity_check'),foreignKeys:db.prepare('SELECT * FROM pragma_foreign_key_check LIMIT 100').all()})).deferred();
    }
    const {BusinessRuntime}=await import('./businessRuntime.js');
    const runtime=new BusinessRuntime(db,()=>{throw Error('No external RPC');});
    if(configuration)runtime.configure({...configuration,analysisOnly:true});
    if(operation==='runtime.load')return runtime.load(input.kind,input.options);
    if(operation==='domain.call'){
      return await runtime.call({...input,requestId});
    }
    throw Error('Unsupported storage task');
  } finally {db.close();}
}
process.once('message',async job=>{
  let reply;
  try {reply={result:await execute(job)};}
  catch(e){reply={error:{code:e.code||'STORAGE_READ_FAILED',statusCode:e.statusCode||503}};}
  process.send(reply,()=>process.exit(0));
});
