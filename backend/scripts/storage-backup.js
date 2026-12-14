import {admittedMaintenance} from '../storage/maintenanceAdmission.js';
const args=process.argv.slice(2);
let result;
if(args.length===3&&args[0]==='--capture'){
  result=await admittedMaintenance('file.copy',args[1],{destination:args[2],capture:true});
}else if(args.length===3&&args[0]==='--check'){
  result=await admittedMaintenance('file.check',args[2],{unit:args[1]});
}else if(args.length===2&&!args[0].startsWith('--')){
  result=await admittedMaintenance('file.copy',args[0],{destination:args[1]});
}else{
  throw Error('Uso: storage:backup [--capture] origen.sqlite destino.sqlite | --check integrity|foreign-keys candidato.sqlite');
}
console.log(JSON.stringify(result,null,2));
