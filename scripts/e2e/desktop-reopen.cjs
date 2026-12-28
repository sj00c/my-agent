// Windows: npm run desktop:build && node scripts/e2e/desktop-reopen.cjs
// Run the desktop bundle with a private profile, port and child server. No installed app or Docker needed.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { createHmac, randomBytes } = require('node:crypto');

async function run() {
  const root = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mybot-reopen-'));
  const dir = path.join(root, 'dist', 'desktop');
  fs.mkdirSync(dir, { recursive: true });
  const socket = require('node:net').createServer();
  await new Promise(resolve => socket.listen(0, '127.0.0.1', resolve));
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const bundle = fs.readFileSync('dist/desktop/main.cjs', 'utf8');
  assert.ok(bundle.includes('http://127.0.0.1:4318'));
  assert.ok(bundle.includes('PORT: "4318"'));
  fs.writeFileSync(path.join(dir, 'main.cjs'), bundle.replaceAll('127.0.0.1:4318', `127.0.0.1:${port}`).replace('PORT: "4318"', `PORT: "${port}"`));
  fs.copyFileSync('dist/desktop/preload.cjs', path.join(dir, 'preload.cjs'));
  fs.copyFileSync(__filename, path.join(root, 'dist/server.js'));
  fs.copyFileSync(__filename, path.join(root, 'test.cjs'));
  const child = require('node:child_process').spawn(require('electron'), [path.join(root, 'test.cjs'), `--user-data-dir=${root}`], { stdio: 'inherit' });
  const code = await new Promise(resolve => child.once('exit', resolve));
  assert.equal(code, 0);
  const deadline = Date.now() + 25000;
  while (!fs.existsSync(path.join(root, 'passed'))) {
    assert.ok(Date.now() < deadline, `Relaunch did not finish: ${root}`);
    await require('node:timers/promises').setTimeout(200);
  }
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10 });
  console.log('PASS: startup socket drops, refused connection, cancel, reopen, restart, child shutdown and fresh navigation');
}

function server() {
  const root = process.env.AGENT_DESK_DATA_DIR;
  const secret = randomBytes(32).toString('hex');
  fs.writeFileSync(path.join(root, 'api-secret'), secret);
  process.on('disconnect', () => process.exit(1));
  process.on('message', message => {
    if (message === 'shutdown') {
      fs.writeFileSync(path.join(root, 'stopped'), String(process.pid));
      process.exit(0);
    }
  });
  const drops = new Set(['/api/session/proof', '/api/sessions', '/api/health', '/api/storage/status']);
  const listener = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    if (drops.delete(url.pathname)) return req.socket.destroy();
    if (url.pathname === '/') {
      assert.equal(drops.size, 0);
      return res.end(`<title>child-${process.pid}</title>`);
    }
    if (url.pathname === '/offline') {
      listener.close();
      res.end();
      listener.closeIdleConnections();
      return;
    }
    const data = {
      '/api/session/proof': { proof: createHmac('sha256', secret).update(url.searchParams.get('nonce') || '').digest('hex') },
      '/api/storage/status': { dataRoot: root }, '/api/sessions': { sessions: [] },
      '/api/health': { docker: { available: false, imageReady: false }, providers: [{ id: 'claude' }, { id: 'codex' }] },
      '/api/history/sources': { sources: [] },
    };
    res.end(JSON.stringify(data[url.pathname] || {}));
  });
  listener.listen(Number(process.env.PORT), '127.0.0.1');
}

function desktop() {
  const { app, dialog } = require('electron');
  process.env.AGENT_DESK_DATA_DIR = __dirname;
  for (const name of ['appData', 'documents', 'logs', 'userData']) app.setPath(name, __dirname);
  function fail(error) { console.error(error); app.exit(1); }
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);
  setTimeout(() => fail('Desktop timeout'), 20000).unref();
  dialog.showErrorBox = (title, detail) => fail(`${title}: ${detail}`);
  let attempts = 0;
  dialog.showMessageBoxSync = options => {
    assert.match(options.detail, /ERR_CONNECTION_REFUSED/);
    assert.doesNotMatch(options.detail, /npm run/);
    assert.equal(options.cancelId, 1);
    if (++attempts === 1) {
      setImmediate(() => app.emit('second-instance', {}, []));
      return 1;
    }
    assert.equal(attempts, 2);
    fs.writeFileSync(path.join(__dirname, 'confirmed'), 'yes');
    return 0;
  };
  app.on('browser-window-created', (_, win) => {
    let failed = false;
    win.webContents.on('did-fail-load', (_, code, description, url, main) => {
      if (!main) return;
      console.log('Navigation failed:', code, description, url);
      failed = true;
    });
    win.webContents.once('did-finish-load', async () => {
      if (win.isDestroyed()) return; // The temporary startup window may already have closed.
      const url = win.webContents.getURL();
      if (failed || !url.startsWith('http://127.0.0.1:')) return;
      const title = await win.webContents.executeJavaScript('document.title');
      assert.match(title, /^child-\d+$/);
      const previous = path.join(__dirname, 'previous');
      if (fs.existsSync(previous)) {
        assert.ok(fs.existsSync(path.join(__dirname, 'confirmed')));
        const stopped = fs.readFileSync(path.join(__dirname, 'stopped'), 'utf8');
        assert.equal(`child-${stopped}`, fs.readFileSync(previous, 'utf8'));
        assert.notEqual(title, `child-${stopped}`);
        app.once('quit', () => fs.writeFileSync(path.join(__dirname, 'passed'), 'ok'));
        app.quit();
        return;
      }
      fs.writeFileSync(previous, title);
      win.destroy();
      await (await fetch(new URL('/offline', url))).text();
      app.emit('second-instance', {}, []);
    });
  });
  require('./dist/desktop/main.cjs');
}

if (process.versions.electron && process.env.ELECTRON_RUN_AS_NODE) server();
else if (process.versions.electron) desktop();
else run().catch(error => { console.error(error); process.exitCode = 1; });
