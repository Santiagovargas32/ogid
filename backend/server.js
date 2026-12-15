import {readRuntimeLimit} from './utils/runtimeLimit.js';


if (import.meta.main) {
  const args = process.argv.slice(2);
  const limit = readRuntimeLimit(args);
  const generation=args.includes('--ensayo-copia');
  if (generation && !args.includes('--demo-local') || args.some(arg=>!['--demo-local','--ensayo-copia'].includes(arg) && !arg.startsWith('--run-for-ms='))) {
    throw Error('Unsupported profile');
  }
  if (args.includes('--demo-local')) {
    const {runDemo} = await import('./localDemo.js');
    await runDemo(limit,{generation});
  } else {
    const {run} = await import('./editorialServer.js');
    await run();
  }
}
