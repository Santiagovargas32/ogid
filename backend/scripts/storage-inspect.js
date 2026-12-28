import {setTimeout as delay} from "node:timers/promises";
import {admittedMaintenance} from "../storage/maintenanceAdmission.js";
import { storageMaintenanceOptions } from "./storage-options.js";

const args=process.argv.slice(2),watch=args.includes("--watch"),full=args.includes("--full");
const {databasePath}=storageMaintenanceOptions(args.find(arg=>arg!=="--watch"&&arg!=="--full"));
const controller=new AbortController(),{signal}=controller;
const stop=()=>controller.abort();
process.once('SIGINT',stop);
process.once('SIGTERM',stop);
let previous=null;
try{
  do {
    // Wait for native exit before scheduling another sample, even with --full.
    const result=await admittedMaintenance('file.inspect',databasePath,{full},undefined,{signal});
    const delta=previous?Object.fromEntries(Object.entries(result.counts).map(([table,n])=>[table,n-previous[table]])):null;
    console.log(JSON.stringify({databasePath,mode:'read-only',...result,delta},null,2));
    previous=result.counts;
    if(watch)await delay(5000,undefined,{signal});
  }while(watch&&!signal.aborted);
}catch(error){
  if(!signal.aborted)throw error;
}finally{
  process.off('SIGINT',stop);
  process.off('SIGTERM',stop);
}
