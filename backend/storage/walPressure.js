import {AsyncLocalStorage} from 'node:async_hooks';
export const storageExecutionContext=new AsyncLocalStorage();
export function walWriteGuard(database,buffer,volumeFence,staleMs){
  const pressure=new Int32Array(buffer);
  return ()=>{
    // A transaction already admitted must finish or roll back atomically.
    // Lease renewal/cancellation and shutdown remain available under pressure.
    if(!database.inTransaction && volumeFence && !storageExecutionContext.getStore()?.control){
      const fence=new BigInt64Array(volumeFence);
      const age=Date.now()-Number(Atomics.load(fence,0));
      if(age<0||age>staleMs||Atomics.load(fence,1)!==0n)
        throw Object.assign(Error('Storage needs a fresh volume sample'),{code:'STORAGE_RESOURCE_PRESSURE',statusCode:503,notExecuted:false});
    }
    if(!database.inTransaction && Atomics.load(pressure,0)===1 && !storageExecutionContext.getStore()?.control)
      throw Object.assign(Error('WAL checkpoint is behind; retry after progress'),{code:'STORAGE_WAL_BACKPRESSURE',statusCode:503});
  };
}
