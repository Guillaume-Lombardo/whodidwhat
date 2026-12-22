// Separate worker process so SIGKILL cannot run the store's exception handlers.
import { openDatabase } from '@whodidwhat/core/db';
import { runAnalysis } from '../../dist/runner.js';
import { Store } from '../../dist/store.js';

const [file, args, at] = process.argv.slice(2);
const store = new Store(openDatabase(file));
const save = store.savePartial.bind(store);
let writes = 0;
store.savePartial = (...params) => {
  const ok = save(...params);
  if (ok && ++writes === Number(at)) process.kill(process.pid, 'SIGKILL');
  return ok;
};
await runAnalysis({ ...JSON.parse(args), signal: new AbortController().signal, store });
