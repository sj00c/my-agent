// Runner image build step: `node runner/install-runtime.mjs <esbuild metafile> <directory>` installs into
// <directory>/node_modules exactly the packages runner.mjs imports (esbuild --packages=external), at the root
// package.json versions with the root package-lock.json's dependency closure, instead of every app dependency.
// Optional native builds for another C library (the SDKs' *-musl binaries) are removed: the image is Debian/glibc,
// and the lock file carries no libc field that npm could filter on.
import { execFileSync } from 'node:child_process';
import { copyFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';

const [metafile, directory] = process.argv.slice(2);
if (!metafile || !directory) throw new Error('usage: node runner/install-runtime.mjs <metafile> <directory>');
const { outputs } = JSON.parse(readFileSync(metafile, 'utf8'));
const { dependencies: available } = JSON.parse(readFileSync('package.json', 'utf8'));
const builtins = new Set(builtinModules);
const names = new Set();
for (const { imports } of Object.values(outputs)) {
  for (const { path: specifier, external } of imports) {
    if (!external || specifier.startsWith('node:') || builtins.has(specifier)) continue;
    names.add(specifier.split('/').slice(0, specifier.startsWith('@') ? 2 : 1).join('/'));
  }
}
const dependencies = {};
for (const name of [...names].sort()) {
  if (!available[name]) throw new Error(`runner imports ${name}, which is not a production dependency in package.json.`);
  dependencies[name] = available[name];
}
writeFileSync(path.join(directory, 'package.json'), `${JSON.stringify({ name: 'my-bot-runner', private: true, dependencies }, null, 2)}\n`);
copyFileSync('package-lock.json', path.join(directory, 'package-lock.json'));
console.log(`runner runtime packages: ${Object.keys(dependencies).join(', ')}`);
execFileSync('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: directory, stdio: 'inherit' });

const modules = path.join(directory, 'node_modules');
for (const entry of readdirSync(modules)) {
  const packages = entry.startsWith('@') ? readdirSync(path.join(modules, entry)).map(name => path.join(entry, name)) : [entry];
  for (const name of packages) {
    let libc;
    try { ({ libc } = JSON.parse(readFileSync(path.join(modules, name, 'package.json'), 'utf8'))); } catch { continue; }
    if (Array.isArray(libc) && !libc.includes('glibc')) {
      rmSync(path.join(modules, name), { recursive: true });
      console.log(`removed ${name} (libc ${libc.join(', ')})`);
    }
  }
}
