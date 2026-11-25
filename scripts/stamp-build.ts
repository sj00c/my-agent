// Last step of `npm run build`: records which source (and package-lock.json) this dist/ was built from, so a manual
// build counts as current and an update knows whether node_modules has to be reinstalled.
import { fingerprint, lockHash, writeStamp } from '../server/build-fingerprint.js';

const root = process.cwd();
await writeStamp(root, { source: await fingerprint(root, false), build: await fingerprint(root, true), lock: await lockHash(root) });
