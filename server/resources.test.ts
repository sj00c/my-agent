import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { isPackagedApp, resourceRoot, sourceCheckout } from './resources.js';

test('bundled assets resolve from the packaged resources folder, else the repository cwd', () => {
  const cwd = path.resolve('/work/data');
  assert.equal(resourceRoot({}, cwd), cwd);
  assert.equal(resourceRoot({ MYBOT_RESOURCES_DIR: path.resolve('/apps/My-bot/resources/app') }, cwd), path.resolve('/apps/My-bot/resources/app'));
  assert.equal(resourceRoot({ MYBOT_RESOURCES_DIR: 'bundle' }, cwd), path.join(cwd, 'bundle'));
  assert.equal(isPackagedApp({}), false);
  assert.equal(isPackagedApp({ MYBOT_RESOURCES_DIR: 'bundle' }), true);
});

test('updates build from the repository, or from the checkout a packaged app was made in, never from a bare package', () => {
  const cwd = path.resolve('/work/repo');
  const app = path.resolve('/apps/My-bot/resources/app');
  assert.equal(sourceCheckout({}, cwd), cwd);
  assert.equal(sourceCheckout({ MYBOT_RESOURCES_DIR: app, MYBOT_SOURCE_DIR: path.resolve('/src/agent-desk') }, cwd), path.resolve('/src/agent-desk'));
  assert.equal(sourceCheckout({ MYBOT_RESOURCES_DIR: app }, cwd), null);
});
