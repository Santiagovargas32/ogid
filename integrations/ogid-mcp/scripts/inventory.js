import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { OGID_OPERATIONS, OPERATIONS_VERSION } from "../../../backend/contracts/ogidOperations.js";
const unique = new Set(OGID_OPERATIONS.map(op => `${op.method} ${op.path}`));
const machineTarget=fileURLToPath(new URL('../API-MCP.contract.json',import.meta.url));
const machine=JSON.stringify({contractVersion:OPERATIONS_VERSION,routes:unique.size,operations:OGID_OPERATIONS,localTransports:[]},null,2)+'\n';
if(process.argv.includes('--check-json')){
  if(readFileSync(machineTarget,'utf8')!==machine)throw new Error('API-MCP.contract.json difiere del contrato: ejecutar npm run inventory:json.');
  console.log(`Inventario ejecutable válido: ${unique.size} rutas, ${OGID_OPERATIONS.length} operaciones.`);
}else if(process.argv.includes('--json')){
  writeFileSync(machineTarget,machine);console.log(`Inventario ejecutable generado: ${unique.size} rutas, ${OGID_OPERATIONS.length} operaciones.`);
} else throw Error('Use --check-json or --json');
