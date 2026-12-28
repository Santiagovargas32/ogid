import { parentPort, workerData } from 'node:worker_threads';
import { readFile } from 'node:fs/promises';
import { PressurePolicy, writePressure } from './resourceAdmission.js';

const policy=new PressurePolicy(workerData.policy);
function full(text){const value=/^full .*?avg10=([\d.]+)/m.exec(text)?.[1];return value===undefined?NaN:Number(value);}
let previous;
async function sample(){
  let result;
  try{
    const [memory,memPsi,ioPsi,cpuPsi,cpu]=await Promise.all([readFile('/proc/meminfo','utf8'),readFile('/proc/pressure/memory','utf8'),readFile('/proc/pressure/io','utf8'),readFile('/proc/pressure/cpu','utf8'),readFile('/proc/stat','utf8')]);
    const available=/^MemAvailable:\s+(\d+) kB/m.exec(memory)?.[1];
    const ticks=cpu.split('\n')[0].trim().split(/\s+/).slice(1,9).map(Number);
    const total=ticks.reduce((a,b)=>a+b,0);
    const ioWait=previous && total>previous.total ? Math.max(0,100*(ticks[4]-previous.wait)/(total-previous.total)) : null;
    previous={total,wait:ticks[4]};
    result={cpuSome:Number(/^some .*?avg10=([\d.]+)/m.exec(cpuPsi)?.[1]),ioWait,availableBytes:available===undefined?NaN:Number(available)*1024,memoryFull:full(memPsi),ioFull:full(ioPsi)};
  }catch{result=null;}
  writePressure(workerData.buffer,policy.observe(result,Date.now(),performance.now()));parentPort.postMessage({sample:true});
  setTimeout(sample,workerData.policy.sampleIntervalMs);
}
void sample();
