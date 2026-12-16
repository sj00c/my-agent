import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { claudeChatsSync, SYNC_EVERY_MS } from '../desktop/claude-chats-sync.js';

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

/** claude.ai answers from a script: `organizations` gets one call each in order; every other route is a one-chat account. */
async function fixture(t: { after(fn: () => Promise<void>): void }, organizations: Array<() => Response>) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-claude-chats-'));
  const calls = { organizations: 0, imports: 0 };
  const sync = claudeChatsSync({
    stateFile: path.join(root, 'state.json'),
    async fetch(url) {
      const route = new URL(url).pathname.replace('/api', '');
      if (route === '/organizations') {
        const answer = organizations[Math.min(calls.organizations++, organizations.length - 1)];
        return answer();
      }
      if (route.endsWith('/chat_conversations')) return json([{ uuid: 'chat-1', updated_at: '2026-01-01T00:00:00Z' }]);
      if (route.includes('/chat_conversations/')) return json({ uuid: 'chat-1', chat_messages: [] });
      return json([]);
    },
    async enabled() { return true; },
    async importBatch() { calls.imports++; return 1; },
    changed() {},
  });
  t.after(async () => { sync.stop(); await rm(root, { recursive: true, force: true }); });
  return { sync, calls };
}
const account = () => json([{ uuid: 'org-1', capabilities: ['chat'] }]);
/** The timer callback starts a sync nobody awaits; there is no event for it, so wait for the import with a bounded poll. */
async function waitFor(done: () => boolean): Promise<void> { for (let attempt = 0; attempt < 100 && !done(); attempt++) await delay(10); }

test('a first sync that fails on the network is tried again after 30 minutes', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t, [() => { throw new TypeError('fetch failed'); }, account]);
  await f.sync.start();
  assert.equal(f.sync.status().error, 'fetch failed');
  assert.equal(f.sync.status().loggedIn, false);
  assert.equal(f.calls.imports, 0);
  t.mock.timers.tick(SYNC_EVERY_MS);
  await waitFor(() => f.calls.imports > 0);
  assert.equal(f.calls.imports, 1);
  assert.equal(f.sync.status().loggedIn, true);
  assert.equal(f.sync.status().error, undefined);
});

test('after a 401 the periodic sync does not ask claude.ai again until the user logs in', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const f = await fixture(t, [() => json({}, 401), account]);
  await f.sync.start();
  assert.equal(f.sync.status().loggedIn, false);
  assert.equal(f.sync.status().error, undefined);
  t.mock.timers.tick(SYNC_EVERY_MS * 2);
  await delay(100);
  assert.equal(f.calls.organizations, 1);
  assert.equal(f.calls.imports, 0);
});
