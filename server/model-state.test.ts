import test from 'node:test';
import assert from 'node:assert/strict';
import type { SessionDetail } from '../shared/types.js';
import { emptySessionState, sessionReducer } from '../web/src/session-state.js';

test('reopening after a model change does not restore the old concrete model from event history', () => {
  const detail: SessionDetail = {
    session: { id: 'session', title: 'Conversation', provider: 'claude', model: 'opus', status: 'completed', createdAt: '2026-01-01', updatedAt: '2026-01-02' },
    events: [
      { id: 1, turnId: 'previous-turn', at: '2026-01-01', type: 'model', model: 'previous-concrete-model' },
      { id: 2, turnId: 'previous-turn', at: '2026-01-01', type: 'text', messageId: 'answer', text: 'Preserved answer', mode: 'replace' },
    ],
  };
  const reopened = sessionReducer(emptySessionState(), { type: 'hydrate', detail });
  assert.equal(reopened.session?.model, 'opus');
  assert.equal(reopened.session?.resolvedModel, undefined);
  assert.equal(reopened.messages[0].text, 'Preserved answer');
  const running = sessionReducer(reopened, {
    type: 'event', event: { id: 3, turnId: 'next-turn', at: '2026-01-02', type: 'model', model: 'new-sdk-reported-model' },
  });
  assert.equal(running.session?.resolvedModel, 'new-sdk-reported-model');
});

test('a model-selection event updates another open view without changing the turn or adding chat entries', () => {
  const hydrated = sessionReducer(emptySessionState(), {
    type: 'hydrate', detail: {
      session: { id: 'session', title: 'Conversation', provider: 'claude', model: 'sonnet', resolvedModel: 'previous-concrete-model', status: 'completed', sdkSessionId: 'existing-context', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
      events: [{ id: 1, turnId: 'turn', at: '2026-01-01', type: 'text', messageId: 'answer', text: 'Preserved answer', mode: 'replace' }],
    },
  });
  const updated = sessionReducer(hydrated, {
    type: 'event', event: { id: 2, turnId: 'metadata-event', at: '2026-01-02', type: 'model-selection', model: null },
  });
  assert.equal(updated.session?.model, undefined);
  assert.equal(updated.session?.resolvedModel, undefined);
  assert.equal(updated.session?.sdkSessionId, 'existing-context');
  assert.equal(updated.session?.status, 'completed');
  assert.equal(updated.messages, hydrated.messages);
  assert.equal(updated.turnStatuses, hydrated.turnStatuses);
});

test('approval events track which requests are still pending, for the quick-chat orb badge', () => {
  const hydrated = sessionReducer(emptySessionState(), {
    type: 'hydrate', detail: {
      session: { id: 'session', title: 'Conversation', provider: 'claude', status: 'running', activeTurnId: 'turn', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
      events: [
        { id: 1, turnId: 'turn', at: '2026-01-01', type: 'approval', approvalId: 'first', status: 'pending', tool: 'Bash', risk: 'write' },
        { id: 2, turnId: 'turn', at: '2026-01-01', type: 'approval', approvalId: 'second', status: 'pending', tool: 'Bash', risk: 'write' },
        { id: 3, turnId: 'turn', at: '2026-01-01', type: 'approval', approvalId: 'first', status: 'allowed', tool: 'Bash', risk: 'write' },
      ],
    },
  });
  assert.deepEqual(hydrated.pendingApprovals, ['second']);
  const expired = sessionReducer(hydrated, { type: 'event', event: { id: 4, turnId: 'turn', at: '2026-01-02', type: 'approval', approvalId: 'second', status: 'expired', tool: 'Bash', risk: 'write' } });
  assert.deepEqual(expired.pendingApprovals, []);
});

test('a compaction from the runner is validated and shown as a summary divider that keeps the SDK conversation', async () => {
  const { parseEvent } = await import('./runtime.js');
  assert.deepEqual(parseEvent({ type: 'compacted', trigger: 'auto', beforeTokens: 201_532, afterTokens: 18_204 }), { type: 'compacted', trigger: 'auto', beforeTokens: 201_532, afterTokens: 18_204 });
  assert.deepEqual(parseEvent({ type: 'compacted', trigger: 'auto', beforeTokens: 201_532, afterTokens: -1 }), { type: 'compacted', trigger: 'auto', beforeTokens: 201_532 }, 'a bad optional size is dropped');
  assert.equal(parseEvent({ type: 'compacted', trigger: 'sometimes', beforeTokens: 1 }), undefined);
  assert.equal(parseEvent({ type: 'compacted', trigger: 'auto', beforeTokens: Number.NaN }), undefined);

  const hydrated = sessionReducer(emptySessionState(), {
    type: 'hydrate', detail: {
      session: { id: 'session', title: 'Conversation', provider: 'claude', status: 'running', activeTurnId: 'turn', sdkSessionId: 'sdk', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
      events: [{ id: 1, turnId: 'turn', at: '2026-01-01', type: 'text', messageId: 'answer', text: '...', mode: 'replace' }],
    },
  });
  const compacted = sessionReducer(hydrated, { type: 'event', event: { id: 2, turnId: 'turn', at: '2026-01-02', type: 'compacted', trigger: 'auto', beforeTokens: 201_532, afterTokens: 18_204 } });
  assert.deepEqual(compacted.contextResets, [{ key: 'compacted:2', at: '2026-01-02', order: 2, summarized: { beforeTokens: 201_532, afterTokens: 18_204 } }]);
  assert.equal(compacted.session?.sdkSessionId, 'sdk', 'unlike a reset, the model keeps the same conversation');
  assert.equal(compacted.messages, hydrated.messages);
});

test('the runner model list is validated: unknown efforts and bad ids are dropped', async () => {
  const { parseEvent } = await import('./runtime.js');
  assert.deepEqual(parseEvent({ type: 'models', models: [
    { id: 'claude-opus-5-5', name: 'Opus 5.5', description: 'x', efforts: ['low', 'max', 'ultra', 7] },
    { id: 'bad\nid', name: 'n' },
    { id: 'haiku', name: 'Haiku' },
  ] }), { type: 'models', models: [
    { id: 'claude-opus-5-5', name: 'Opus 5.5', description: 'x', efforts: ['low', 'max'] },
    { id: 'haiku', name: 'Haiku', description: '' },
  ] });
  assert.equal(parseEvent({ type: 'models', models: 'x' }), undefined);
});

test('the Claude picker lists the saved account models once a run reported them, and the aliases before that', async t => {
  const { modelCatalog, saveClaudeModels } = await import('./models.js');
  const { Store } = await import('./store.js');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-catalog-'));
  const store = new Store(root);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  assert.deepEqual((await modelCatalog('claude', store.db)).models.map(model => model.id), ['sonnet', 'opus', 'haiku']);
  saveClaudeModels(store.db, [{ id: 'claude-opus-5-5', name: 'Opus 5.5', description: '', efforts: ['high', 'max'] }]);
  const saved = await modelCatalog('claude', store.db);
  assert.deepEqual(saved.models, [{ id: 'claude-opus-5-5', name: 'Opus 5.5', description: '', efforts: ['high', 'max'] }]);
  assert.ok(saved.fetchedAt);
  saveClaudeModels(store.db, []);
  assert.equal((await modelCatalog('claude', store.db)).models.length, 1, 'an empty report keeps the last list');
});
