import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { isPackagedApp, resourceRoot } from './resources.js';

test('bundled assets resolve from the packaged resources folder, else the repository cwd', () => {
  const cwd = path.resolve('/work/data');
  assert.equal(resourceRoot({}, cwd), cwd);
  assert.equal(resourceRoot({ MYBOT_RESOURCES_DIR: path.resolve('/apps/My-bot/resources/app') }, cwd), path.resolve('/apps/My-bot/resources/app'));
  assert.equal(resourceRoot({ MYBOT_RESOURCES_DIR: 'bundle' }, cwd), path.join(cwd, 'bundle'));
  assert.equal(isPackagedApp({}), false);
  assert.equal(isPackagedApp({ MYBOT_RESOURCES_DIR: 'bundle' }), true);
});
