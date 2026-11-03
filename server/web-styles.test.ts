import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const webSource = path.resolve(import.meta.dirname, '../web/src');
const styleImports = (file: string) => [...readFileSync(path.join(webSource, file), 'utf8').matchAll(/^import '([^']+\.css)';$/gm)].map(match => match[1]);

test('main.tsx lists every component stylesheet so the cascade order survives code splitting', () => {
  const manifest = new Set(styleImports('main.tsx'));
  const missing = readdirSync(webSource)
    .filter(file => /\.tsx?$/.test(file) && file !== 'main.tsx')
    .flatMap(file => styleImports(file).filter(sheet => !manifest.has(sheet)).map(sheet => `${file}: ${sheet}`));
  assert.deepEqual(missing, []);
});
