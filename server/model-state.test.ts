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
