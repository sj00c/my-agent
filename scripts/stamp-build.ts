// Last step of `npm run build`: records which source this dist/ was built from, so a manual build counts as current.
import { fingerprint, writeStamp } from '../server/build-fingerprint.js';

const root = process.cwd();
await writeStamp(root, { source: await fingerprint(root, false), build: await fingerprint(root, true) });
