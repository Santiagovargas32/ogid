import Database from 'better-sqlite3';
import {storageOperationContract} from '../contracts/storageOperations.js';

// No query strings or paths from HTTP. The parent chooses a fixed operation.
async function execute({databasePath,operation,input,requestId,configuration,targetDev}) {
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
    const {lstatSync,readFileSync,opendirSync,realpathSync}=await import('node:fs');
    const {join,resolve}=await import('node:path');
    const files=new Map(),candles=[],paths=input.paths??{};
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
    function walk(dir,depth=0){
      if(!inspect(dir))return;
      if(depth>8)throw Error('Legacy tree too deep');
      const entries=opendirSync(dir);
      try{
        for(let e;(e=entries.readSync());){
          if(++count>1024)throw Error('Legacy inventory too large');
          const file=join(dir,e.name);
          if(e.isDirectory())walk(file,depth+1);
          else if(e.isFile()&&file.endsWith('.jsonl')){add(file);candles.push(file);}
        }
      }finally{entries.closeSync();}
    }
    for(const name of [paths.news,paths.research,paths.alerts,...Object.values(paths.snapshots??{}),...Object.values(paths.audits??{})])add(name);
    walk(paths.candlesDir);
    return {files,candles};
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
    return {sourceDevice:file.dev,targetDevice:statSync(destination).dev,bytes:file.size+(wal?.size??0)};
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
      const result=await copy(databasePath,join('/proc/self/fd/'+fd,relative(parent,input.destination)));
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
    if(operation==='agent.read'){
      const {AgentRepository,AGENT_READER_METHODS}=await import('./agentRepository.js');
      if(AGENT_READER_METHODS.has(input.method))return new AgentRepository(runtime).call(input.method,input.args);
    }
    if(operation==='domain.call'){
      if(input.service==='admin'&&input.method==='history')return runtime.adminHistory(input.args?.[0]);
      if(input.service==='admin'&&input.method==='historyRevision')return runtime.adminHistoryRevision(input.args?.[0]);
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
