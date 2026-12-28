import { devChannel } from './dev-updates.js';

// One check per process. Never run the HTTP server or start a second update timer here.
delete process.env.ELECTRON_RUN_AS_NODE;
process.once('disconnect', () => process.exit(1));
devChannel(process.argv[2]!, { fetch: process.argv[3] === 'fetch' }).then(
  git => ({ git }),
  error => ({ error: error instanceof Error ? error.message : String(error) }),
).then(result => process.send!(result, (error: Error | null) => process.exit(error ? 1 : 0)));
