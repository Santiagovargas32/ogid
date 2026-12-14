// Pure planning model. No files are created, moved or rotated.
import {marginBytes} from './volumeBudget.js';
import {RUNTIME_POLICY} from '../config/runtimePolicy.js';
const MiB=2**20;
export function capacityScenario({changes=Array.from({length:30},(_,i)=>i+1),dailyMiB=96,weekEnd=7,
  archiveMiB=8192,preMigration=true,coincident=false,free={},occupied={},policy=RUNTIME_POLICY.storage.volumeBudget}={}){
  const days=new Set(changes),daily=[],weekly=[];
  if([...days].some(n=>!Number.isInteger(n)||n<1||n>30))throw RangeError('Outside active window');
  let generations=0;
  for(let day=1;day<=30;day++){
    // The incoming cut must be validated before the oldest one can rotate.
    const distinct=new Set([...daily.slice(-3),...weekly.slice(-2)]);
    if(days.has(day)){daily.push(day);distinct.add(day);}
    if((day-weekEnd)%7===0&&daily.length)weekly.push(daily.at(-1));
    if(day===30&&preMigration)distinct.add(coincident&&daily.length?daily.at(-1):'before');
    generations=Math.max(generations,distinct.size);
  }
  const main=256+dailyMiB*days.size,restore=generations?main:0;
  const report={generations,restoreMiB:restore};
  for(const [role,peak] of Object.entries({SSD:main+128+4+128+128,HDD:archiveMiB+main*generations+restore+512+128})){
    const {quotaBytes,floorBytes}=policy[role];
    const budget=marginBytes(quotaBytes,occupied[role]??0,free[role]??(quotaBytes+floorBytes),floorBytes);
    report[role]={peakMiB:peak,deficitMiB:Math.max(0,peak-budget/MiB)};
  }
  return report;
}
