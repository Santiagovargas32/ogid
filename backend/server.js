import {readRuntimeLimit} from './utils/runtimeLimit.js';


if (import.meta.main) {
  const args = process.argv.slice(2);
  const limit = readRuntimeLimit(args);
  if (args.some(arg=>arg !== '--demo-local' && !arg.startsWith('--run-for-ms='))) {
    throw Error('Unsupported profile');
  }
  if (args.includes('--demo-local')) {
    const {runDemo} = await import('./localDemo.js');
    await runDemo(limit);
  } else {
    const {run} = await import('./editorialServer.js');
    await run();
  }
}
