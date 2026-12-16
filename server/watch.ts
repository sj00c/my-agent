import { createHash } from 'node:crypto';
import type { Page } from 'puppeteer-core';
import { automationApi, type WatchSchedule, type WatchSnapshot } from './automation.js';
import { withComputerPage } from './computer.js';
import { eventsApi } from './events.js';
import { FeatureError, type FeatureContext, type FeatureService } from './feature-context.js';
import { registerHealthSource } from './initiative.js';
import type { Routine } from '../shared/automation.js';

/** Items kept as already seen, the longest item text / link, the longest watched value, and items listed in one event. */
const MAX_ITEMS = 200, ITEM_TEXT = 300, ITEM_HREF = 500, VALUE_TEXT = 2000, EVENT_ITEMS = 20;
/** Failed checks in a row before the 다시 연결 card appears. */
export const WATCH_FAILURES = 3;
/** The user holds the browser: a later check tries again after this long, and it is no failure. */
const NOT_READY_RETRY_MS = 5 * 60_000;
/** Checks of watch routines that were on before a restart wait this long at least, for the computer to come up. */
const STARTUP_DELAY_MS = 60_000;
const PAGE_WAIT_MS = 15_000;
const NOT_FOUND = '선택한 부분을 페이지에서 찾지 못했습니다.';
const PAGE_FAILED = '페이지를 불러오지 못했습니다. 주소와 인터넷 연결을 확인하세요.';

export type WatchReader = (sessionId: string, schedule: WatchSchedule, signal: AbortSignal) => Promise<WatchSnapshot>;
export interface WatchOptions {
  /** Reads the page; default: the bot's browser (tests pass a stub). */
  read?: WatchReader;
  /** Runs work on a bot browser page for the default reader; default: `withComputerPage` (tests pass a stub). */
  withPage?: typeof withComputerPage;
}

type Baseline = { mode: 'items'; keys: string[] } | { mode: 'value'; value: string };
interface StateRow { baseline: string | null; lastCheckedAt: string; failures: number; lastError: string | null }

const itemKey = (item: { text: string; href: string | null }) => `${item.text}\n${item.href ?? ''}`;
const baselineOf = (snapshot: WatchSnapshot): Baseline => snapshot.mode === 'items' ? { mode: 'items', keys: snapshot.items.slice(0, MAX_ITEMS).map(itemKey) } : { mode: 'value', value: snapshot.value };
/** One key per event: the routine, the check time and what was found (the same change twice is two events). */
const eventKey = (routineId: string, occurredAt: string, payload: Record<string, unknown>) => `${routineId}:${occurredAt}:${createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16)}`;
const brief = (value: string, max: number) => value.length > max ? `${value.slice(0, max - 1)}…` : value;
const notReady = (error: unknown) => error instanceof FeatureError && error.status === 423;
const reasonOf = (error: unknown) => error instanceof FeatureError ? error.message : PAGE_FAILED;

/** Reads the watched part of the page `withComputerPage` opened in a background tab of the bot browser. */
async function readPage(page: Page, schedule: WatchSchedule): Promise<WatchSnapshot> {
  try {
    // Polled on a timer: the check runs in a background tab, where animation frames (the default polling) do not fire.
    await page.waitForFunction((selector: string) => { try { return document.querySelector(selector) !== null; } catch { return true; } }, { timeout: PAGE_WAIT_MS, polling: 250 }, schedule.selector);
  } catch (error) {
    throw new FeatureError(409, error instanceof Error && error.name === 'TimeoutError' ? NOT_FOUND : PAGE_FAILED);
  }
  const read = await page.evaluate((selector: string, items: boolean, limits: { items: number; text: number; href: number; value: number }) => {
    let nodes: Element[];
    try { nodes = Array.from(document.querySelectorAll(selector)); } catch { return { kind: 'invalid' as const }; }
    const clean = (value: string | null | undefined, max: number) => (value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
    const textOf = (node: Element) => (node instanceof HTMLElement ? node.innerText : '') || node.textContent;
    if (!items) return { kind: 'value' as const, value: nodes[0] ? clean(textOf(nodes[0]), limits.value) : null };
    const found: { text: string; href: string | null }[] = [];
    for (const node of nodes.slice(0, limits.items)) {
      const link = node.closest('a') ?? node.querySelector('a');
      const text = clean(textOf(node), limits.text), href = link?.href ? link.href.slice(0, limits.href) : null;
      if (text || href) found.push({ text, href });
    }
    return { kind: 'items' as const, items: found };
  }, schedule.selector, schedule.mode === 'items', { items: MAX_ITEMS, text: ITEM_TEXT, href: ITEM_HREF, value: VALUE_TEXT });
  if (read.kind === 'invalid') throw new FeatureError(409, '선택한 부분 표기가 올바르지 않습니다. 선택자를 다시 확인하세요.');
  if (read.kind === 'items') {
    if (!read.items.length) throw new FeatureError(409, NOT_FOUND);
    return { mode: 'items', items: read.items };
  }
  if (read.value === null) throw new FeatureError(409, NOT_FOUND);
  return { mode: 'value', value: read.value };
}

/**
 * 웹페이지 변화 routines: one timer per enabled watch routine reads its page in the bot's browser every `minutes`.
 * Turning a routine on reads the page once (the baseline: whatever is there counts as already seen). A new item or a changed
 * value is queued for the routine through the normal event pipeline (server/events.ts). A check that finds nothing to read
 * counts as a failure; the 3rd one in a row raises a health card that resolves when a check works again. A browser that is
 * held by the user (423) is no failure: the check is tried again soon. A computer that is not running (503) counts as a failure.
 */
export function installWatch(context: FeatureContext, options: WatchOptions = {}): FeatureService {
  const { db } = context.store;
  const automation = automationApi(context);
  db.exec('CREATE TABLE IF NOT EXISTS automation_watch_state (routine_id TEXT PRIMARY KEY, baseline TEXT, last_checked_at TEXT NOT NULL, failures INTEGER NOT NULL DEFAULT 0, last_error TEXT, updated_at TEXT NOT NULL)');
  const withPage = options.withPage ?? withComputerPage;
  const read: WatchReader = options.read ?? ((sessionId, schedule, signal) => withPage(context, sessionId, signal, page => readPage(page, schedule), { url: schedule.url, tab: 'background' }));
  const timers = new Map<string, NodeJS.Timeout>();
  const running = new Map<string, AbortController>();
  let closed = false;
  const now = () => new Date().toISOString();

  const state = (id: string) => db.prepare('SELECT baseline,last_checked_at AS lastCheckedAt,failures,last_error AS lastError FROM automation_watch_state WHERE routine_id=?').get(id) as StateRow | undefined;
  const previousOf = (row: StateRow | undefined) => row?.baseline ? JSON.parse(row.baseline) as Baseline : undefined;
  const save = (id: string, baseline: Baseline | undefined, failures: number, lastError: string | null) => {
    db.prepare('INSERT INTO automation_watch_state(routine_id,baseline,last_checked_at,failures,last_error,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(routine_id) DO UPDATE SET baseline=excluded.baseline,last_checked_at=excluded.last_checked_at,failures=excluded.failures,last_error=excluded.last_error,updated_at=excluded.updated_at')
      .run(id, baseline ? JSON.stringify(baseline) : null, now(), failures, lastError, now());
  };
  const arm = (id: string, delayMs: number) => {
    clearTimeout(timers.get(id));
    if (closed) return;
    const timer = setTimeout(() => { void check(id); }, delayMs);
    timer.unref();
    timers.set(id, timer);
  };
  const forget = (id: string) => {
    clearTimeout(timers.get(id)); timers.delete(id);
    running.get(id)?.abort(); running.delete(id);
    db.prepare('DELETE FROM automation_watch_state WHERE routine_id=?').run(id);
  };

  /** Queues the event for what is new on the page since `previous` and returns the baseline to keep (no event without a baseline). */
  const diff = (routine: Routine, schedule: WatchSchedule, previous: Baseline | undefined, snapshot: WatchSnapshot): Baseline => {
    const baseline = baselineOf(snapshot);
    if (!previous || previous.mode !== baseline.mode) return baseline;
    const occurredAt = now();
    if (snapshot.mode === 'items' && previous.mode === 'items' && baseline.mode === 'items') {
      const seen = new Set(previous.keys);
      const added = snapshot.items.filter(item => !seen.has(itemKey(item)));
      if (added.length) {
        const payload = { url: schedule.url, added: added.slice(0, EVENT_ITEMS), addedCount: added.length, more: Math.max(0, added.length - EVENT_ITEMS) };
        eventsApi(context).enqueue(routine, {
          key: eventKey(routine.id, occurredAt, payload), provider: 'watch', type: 'added', sender: null, source: schedule.url, occurredAt,
          summary: `새 항목 ${added.length}개: ${brief(added.map(item => item.text || item.href || '').join(' / '), 120)}`, payload,
        });
      }
      // What was seen stays seen even when it leaves the page for a while: an item that comes back is not new again.
      return { mode: 'items', keys: [...baseline.keys, ...previous.keys.filter(key => !baseline.keys.includes(key))].slice(0, MAX_ITEMS) };
    }
    if (snapshot.mode === 'value' && previous.mode === 'value' && snapshot.value !== previous.value) {
      const payload = { url: schedule.url, from: previous.value, to: snapshot.value };
      eventsApi(context).enqueue(routine, {
        key: eventKey(routine.id, occurredAt, payload), provider: 'watch', type: 'changed', sender: null, source: schedule.url, occurredAt,
        summary: `값 변경: ${brief(previous.value, 60)} → ${brief(snapshot.value, 60)}`, payload,
      });
    }
    return baseline;
  };

  async function check(id: string): Promise<void> {
    timers.delete(id);
    if (closed || running.has(id)) return;
    const routine = automation.routine(id);
    if (!routine || !routine.enabled || routine.schedule.kind !== 'watch') { forget(id); return; }
    const schedule = routine.schedule, interval = schedule.minutes * 60_000;
    if (!context.isReady()) { arm(id, NOT_READY_RETRY_MS); return; }
    const controller = new AbortController();
    running.set(id, controller);
    try {
      const snapshot = await read(routine.sessionId, schedule, controller.signal);
      if (controller.signal.aborted) return;
      const row = state(id);
      save(id, diff(routine, schedule, previousOf(row), snapshot), 0, null);
      arm(id, interval);
    } catch (error) {
      if (controller.signal.aborted) return;
      if (notReady(error)) { arm(id, Math.min(interval, NOT_READY_RETRY_MS)); return; }
      const row = state(id), failures = (row?.failures ?? 0) + 1, reason = reasonOf(error);
      save(id, previousOf(row), failures, reason);
      if (failures === WATCH_FAILURES) eventsApi(context).logFailure(routine, `웹페이지 확인이 ${WATCH_FAILURES}번 연속 실패했습니다`, reason);
      arm(id, interval);
    } finally { if (running.get(id) === controller) running.delete(id); }
  }

  const unregisterWatch = automation.registerWatch({
    async check(sessionId, schedule, signal) {
      try { return await read(sessionId, schedule, signal); }
      catch (error) { throw new FeatureError(409, reasonOf(error)); }
    },
    enabled(routine, baseline) {
      if (routine.schedule.kind !== 'watch') return;
      running.get(routine.id)?.abort(); running.delete(routine.id);
      save(routine.id, baselineOf(baseline), 0, null);
      arm(routine.id, routine.schedule.minutes * 60_000);
    },
    stopped: forget,
  });
  const unregisterHealth = registerHealthSource(context, { id: 'watch', probe: () => {
    const rows = db.prepare('SELECT routine_id AS id,last_error AS reason FROM automation_watch_state WHERE failures>=?').all(WATCH_FAILURES) as { id: string; reason: string | null }[];
    return rows.flatMap(row => {
      const routine = automation.routine(row.id);
      // The routine's own bot shows the card, so its [다시 연결] opens that bot's routines.
      return routine?.enabled ? [{ fingerprint: `${routine.id}:watch`, title: `웹페이지 감시 다시 연결 필요: ${routine.name}`, reason: row.reason ?? PAGE_FAILED, target: { surface: 'bot' as const, page: 'routines' as const }, sessionId: routine.sessionId }] : [];
    });
  } });

  // Routines that were on before a restart: the next check follows their own rhythm (a missing baseline is taken at that check).
  for (const routine of automation.watchRoutines()) {
    if (routine.schedule.kind !== 'watch') continue;
    const last = state(routine.id)?.lastCheckedAt;
    arm(routine.id, Math.max(STARTUP_DELAY_MS, last ? Date.parse(last) + routine.schedule.minutes * 60_000 - Date.now() : 0));
  }

  return {
    close() {
      closed = true;
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
      for (const controller of running.values()) controller.abort();
      unregisterWatch(); unregisterHealth();
    },
  };
}
