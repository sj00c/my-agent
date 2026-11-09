import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateSetup, type SetupDeps } from './setup.js';

const only = new Set(['cabinet'] as const);
const evaluate = async (platform: NodeJS.Platform, writable: boolean | undefined) =>
  (await evaluateSetup({ platform, cabinet: () => ({ root: '/Users/kim/Documents/My-bot', writable }) } as unknown as SetupDeps, only)).items;

test('the 서류함 item is ok only when the startup check could write to it', async () => {
  const [ok] = await evaluate('darwin', true);
  assert.equal(ok.id, 'cabinet');
  assert.equal(ok.state, 'ok');
  assert.match(ok.detail, /Documents\/My-bot/);
});

test('an unwritable 서류함 shows its folder and the macOS permission path', async () => {
  const [item] = await evaluate('darwin', false);
  assert.equal(item.state, 'action');
  assert.match(item.detail, /\/Users\/kim\/Documents\/My-bot/);
  assert.match(item.detail, /시스템 설정 > 개인정보 보호 및 보안 > 파일 및 폴더에서 My-bot의 문서 접근을 허용하세요/);
});

test('Windows points at the Documents folder and OneDrive; an unchecked cabinet is not reported ok', async () => {
  const [item] = await evaluate('win32', undefined);
  assert.equal(item.state, 'action');
  assert.match(item.detail, /OneDrive/);
  assert.match(item.detail, /아직 확인하지 못했습니다/);
});

test('without a cabinet getter the checklist has no 서류함 item', async () => {
  const { items } = await evaluateSetup({ platform: 'darwin' } as unknown as SetupDeps, only);
  assert.deepEqual(items, []);
});
