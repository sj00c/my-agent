import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express, { type Response } from 'express';
import puppeteer from 'puppeteer-core';
import { build } from 'esbuild';
import { Store } from './store.js';
import { installAutomation } from './automation.js';
import type { FeatureContext, LocalTool, SubmitOptions } from './feature-context.js';
import type { SessionEvent } from '../shared/types.js';

const CHROME = process.env.CHROME_PATH ?? [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].find(candidate => existsSync(candidate));

const toolNames = [
  'goal_set', 'goal_check', 'web_search', 'web_fetch', 'verify_sources', 'hwp_report',
  'office_inspect', 'office_fill', 'dooray_search', 'dooray_mail_read', 'dooray_mail_draft',
  'gmail_read', 'gmail_draft', 'imap_read', 'imap_draft',
  'contribution_search', 'contribution_issue', 'contribution_pr',
];

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-skills-panel-'));
  const dataDir = path.join(root, 'data'), publicDir = path.join(root, 'public');
  await mkdir(publicDir);
  const store = new Store(dataDir), app = express();
  app.use(express.json());
  const streams = new Set<Response>();
  const submissions: { sessionId: string; text: string; options?: SubmitOptions }[] = [];
  const activeTools = new Set(toolNames);
  let candidateRequests = 0;
  const listeners = new Set<(sessionId: string, event: SessionEvent) => void>();
  app.get('/api/activity', (_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(': ready\n\n');
    streams.add(res);
    res.on('close', () => streams.delete(res));
  });
  app.use((req, _res, next) => {
    if (req.method === 'GET' && req.path === '/api/skills/candidates') candidateRequests++;
    next();
  });
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish(sessionId, turnId, payload) { return store.append(sessionId, turnId, payload); },
    changed(topic, sessionId) {
      const frame = `event: feature\ndata: ${JSON.stringify({ topic, ...(sessionId ? { sessionId } : {}) })}\n\n`;
      for (const stream of streams) stream.write(frame);
    },
    submission: () => undefined,
    onEvent(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    isReady: () => true,
    isBusy: () => false,
    async submit(sessionId, text, options) {
      submissions.push({ sessionId, text, options });
      return { turnId: `synthetic-${submissions.length}`, queued: false };
    },
    async approve() { return true; },
    async review(request) { return { status: 'allowed', input: request.input }; },
  };
  for (const name of toolNames) {
    const tool: LocalTool = {
      name, description: `Synthetic ${name}`, risk: 'read', inputSchema: { type: 'object' },
      available: () => activeTools.has(name),
      async execute() { return { content: [{ type: 'text', text: 'synthetic' }] }; },
    };
    context.tools.set(name, tool);
  }
  const automation = installAutomation(context);
  const bot = store.create('claude', undefined, '패널 회귀 테스트').session;
  const otherBot = store.create('claude', undefined, '후보 격리 테스트').session;
  let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;
  let server: ReturnType<typeof app.listen> | undefined;
  t.after(async () => {
    await browser?.close();
    for (const stream of streams) stream.end();
    if (server) {
      const closed = new Promise<void>(resolve => server!.close(() => resolve()));
      server.closeAllConnections();
      await closed;
    }
    automation.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });

  const entry = `
    import { createRoot } from 'react-dom/client';
    import { useState } from 'react';
    import { SkillsPanel } from './web/src/SkillsPanel';
    import { ComposerPickers, type ComposerPicker } from './web/src/ConversationFeatures';
    import { refreshSkillCandidates, useSkillCandidates } from './web/src/skill-candidates';
    import type { Skill } from './shared/automation';
    import './web/src/grok-panels.css';
    import './web/src/theme.css';
    import './web/src/styles.css';
    function Probe({ sessionId }: { sessionId: string }) {
      const snapshot = useSkillCandidates(sessionId);
      return <output data-probe={sessionId}>{snapshot.loading ? 'loading' : snapshot.error ? 'error:' + snapshot.error : snapshot.skills.map(skill => skill.name).join(',')}</output>;
    }
    function ComposerHarness() {
      const [draft, setDraft] = useState('');
      const [open, setOpen] = useState<ComposerPicker | null>(null);
      const [skills, setSkills] = useState<Skill[]>([]);
      return <><textarea id="composer" value={draft} onChange={event => setDraft(event.target.value)} />
        <ComposerPickers sessionId="${bot.id}" bots={[]} draft={draft} revision={0} open={open} onOpenChange={setOpen} onDraft={setDraft} onRecipient={() => {}} onSkills={setSkills} t={translate} />
        <output id="composer-skills">{skills.map(skill => skill.name).join(',')}</output></>;
    }
    const translate = (ko: string, _en: string) => ko;
    const root = createRoot(document.querySelector('#root')!);
    (window as unknown as { refreshCandidates(sessionId: string): void }).refreshCandidates = refreshSkillCandidates;
    if (location.search === '?probe') {
      (window as unknown as { EventSource: unknown }).EventSource = class {
        onopen: ((event: Event) => void) | null = null;
        onmessage: ((event: MessageEvent<string>) => void) | null = null;
        addEventListener() {}
        close() {}
      };
      root.render(<><Probe sessionId="${bot.id}" /><Probe sessionId="${otherBot.id}" /></>);
    } else if (location.search === '?composer') {
      root.render(<ComposerHarness />);
    } else {
      root.render(<SkillsPanel sessionId="${bot.id}" t={translate} />);
    }
  `;
  await build({
    stdin: { contents: entry, loader: 'tsx', resolveDir: process.cwd(), sourcefile: 'skills-panel-test-entry.tsx' },
    jsx: 'automatic', bundle: true, outfile: path.join(publicDir, 'app.js'),
    loader: { '.woff2': 'file', '.woff': 'file', '.svg': 'file' },
    define: { 'process.env.NODE_ENV': '"production"' },
  });
  app.use(express.static(publicDir));
  app.get('/', (_req, res) => res.type('html').send('<meta charset="utf-8"><link rel="stylesheet" href="/app.css"><div id="root" class="gk" style="height:100vh;overflow:auto;padding:16px"></div><script src="/app.js"></script>'));
  app.use((error: Error & { status?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(error.status ?? 500).json({ error: error.message });
  });
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await puppeteer.launch({
    executablePath: CHROME!, headless: true, userDataDir: path.join(root, 'chrome-profile'), protocolTimeout: 30_000,
    args: ['--no-first-run', '--no-default-browser-check', '--disable-extensions'],
  });
  return { store, context, automation, bot, otherBot, activeTools, submissions, streams, url, browser, get candidateRequests() { return candidateRequests; } };
}

test('skill candidate generations stay bot-scoped and SkillsPanel preserves an unsaved draft across live refreshes', {
  skip: CHROME ? false : 'Chrome/Chromium not installed', timeout: 120_000,
}, async t => {
  const f = await fixture(t);
  const page = await f.browser.newPage();
  page.setDefaultTimeout(10_000);
  const pageErrors: string[] = [];
  page.on('pageerror', error => pageErrors.push(String(error)));
  const waitUntil = async (condition: () => boolean, label: string) => {
    const deadline = Date.now() + 5000;
    while (!condition()) {
      if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
      await new Promise(resolve => setTimeout(resolve, 5));
    }
  };

  await t.test('late candidate responses cannot replace a newer generation or another bot snapshot', async t => {
    const held = new Map<string, Array<(status: number, body: unknown) => Promise<void>>>();
    const finished = new Map<string, number>();
    let holdCandidates = true;
    t.after(() => { holdCandidates = false; });
    const sessionOf = (requestUrl: string) => new URL(requestUrl).searchParams.get('sessionId') ?? '';
    page.on('request', request => {
      void (async () => {
        const requestUrl = new URL(request.url());
        if (holdCandidates && requestUrl.pathname === '/api/skills/candidates') {
          const sessionId = sessionOf(request.url());
          const requests = held.get(sessionId) ?? [];
          requests.push((status, body) => request.respond({ status, contentType: 'application/json', body: JSON.stringify(body) }));
          held.set(sessionId, requests);
          return;
        }
        await request.continue();
      })().catch(error => pageErrors.push(String(error)));
    });
    page.on('requestfinished', request => {
      const requestUrl = new URL(request.url());
      if (requestUrl.pathname === '/api/skills/candidates') {
        const sessionId = sessionOf(request.url());
        finished.set(sessionId, (finished.get(sessionId) ?? 0) + 1);
      }
    });
    await page.setRequestInterception(true);
    await page.goto(`${f.url}/?probe`);
    const a = f.bot.id, b = f.otherBot.id;
    await waitUntil(() => (held.get(a)?.length ?? 0) === 1 && (held.get(b)?.length ?? 0) === 1, 'one initial candidate request per bot');
    const respond = async (sessionId: string, index: number, name: string, status = 200) => {
      const callback = held.get(sessionId)?.[index];
      assert.ok(callback, `held response ${index} for ${sessionId}`);
      const previous = finished.get(sessionId) ?? 0;
      const body = status >= 400 ? { error: name } : { skills: [{ id: `${sessionId}-${name}`, name }], unavailable: {}, probingIds: [] };
      await callback(status, body);
      await waitUntil(() => (finished.get(sessionId) ?? 0) > previous, `candidate response ${index} for ${sessionId}`);
    };

    await page.evaluate((sessionId: string) => (window as unknown as { refreshCandidates(id: string): void }).refreshCandidates(sessionId), a);
    await waitUntil(() => (held.get(a)?.length ?? 0) === 2, 'a newer generation for the first bot');
    await respond(a, 1, 'fresh-a');
    await page.waitForFunction(id => document.querySelector(`[data-probe="${id}"]`)?.textContent === 'fresh-a', {}, a);
    await respond(a, 0, 'stale candidate failure', 500);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(await page.$eval(`[data-probe="${a}"]`, node => node.textContent), 'fresh-a', 'late older data must be discarded');
    assert.equal(await page.$eval(`[data-probe="${b}"]`, node => node.textContent), 'loading', 'the first bot response did not populate the second bot');

    await page.evaluate((sessionId: string) => (window as unknown as { refreshCandidates(id: string): void }).refreshCandidates(sessionId), b);
    await waitUntil(() => held.get(b)?.length === 2, 'second bot refresh');
    await respond(b, 1, 'fresh-b');
    await page.waitForFunction(id => document.querySelector(`[data-probe="${id}"]`)?.textContent === 'fresh-b', {}, b);
    await respond(b, 0, 'stale-b');
    assert.equal(await page.$eval(`[data-probe="${a}"]`, node => node.textContent), 'fresh-a');
    const bRequests = held.get(b)?.length;
    await page.evaluate((sessionId: string) => (window as unknown as { refreshCandidates(id: string): void }).refreshCandidates(sessionId), a);
    await waitUntil(() => (held.get(a)?.length ?? 0) === 3, 'refresh for the first bot only');
    assert.equal(held.get(b)?.length, bRequests, 'refreshing one bot does not issue a request for another bot');
    await respond(a, 2, 'latest candidate failure', 500);
    await page.waitForFunction(id => document.querySelector(`[data-probe="${id}"]`)?.textContent === 'error:latest candidate failure', {}, a);
    await page.evaluate((sessionId: string) => (window as unknown as { refreshCandidates(id: string): void }).refreshCandidates(sessionId), a);
    await waitUntil(() => (held.get(a)?.length ?? 0) === 4, 'candidate recovery request for the first bot');
    await respond(a, 3, 'latest-a-recovered');
    await page.waitForFunction(id => document.querySelector(`[data-probe="${id}"]`)?.textContent === 'latest-a-recovered', {}, a);
    assert.equal(await page.$eval(`[data-probe="${b}"]`, node => node.textContent), 'fresh-b');
    assert.deepEqual(pageErrors, []);
    holdCandidates = false;
  });

  await t.test('tab switches and availability refreshes retain the unsaved personal draft', async () => {
    await page.goto(`${f.url}/?panel`);
    await page.waitForSelector('#skill-tab-personal');
    await page.waitForFunction(() => document.querySelector('.automation-list')?.textContent?.includes('/dooray'));
    const builtins = await page.$eval('.automation-list', node => node.textContent ?? '');
    assert.match(builtins, /\/contribute-issue/);
    assert.match(builtins, /\/contribute-pr/);
    await page.click('#skill-tab-personal');
    await page.waitForSelector('form input[pattern]');
    await page.type('form input[pattern]', 'draft-command');
    await page.type('form textarea', 'Unsaved private draft instructions.');
    await page.click('#skill-tab-builtin');
    await page.click('#skill-tab-personal');
    assert.equal(await page.$eval('form input[pattern]', node => (node as HTMLInputElement).value), 'draft-command');
    assert.equal(await page.$eval('form textarea', node => (node as HTMLTextAreaElement).value), 'Unsaved private draft instructions.');
    assert.equal(f.submissions.length, 0, 'editing or switching tabs never submits the draft');

    await waitUntil(() => f.streams.size > 0, 'the panel activity stream');
    const beforeDisconnect = f.candidateRequests;
    f.activeTools.delete('dooray_search');
    f.context.changed('dooray', f.bot.id);
    await waitUntil(() => f.candidateRequests > beforeDisconnect, 'live unavailable-candidate refresh');
    await page.click('#skill-tab-builtin');
    await page.waitForFunction(() => [...document.querySelectorAll('.automation-list button')].some(button => button.textContent?.includes('/dooray')));
    await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>('.automation-list button')].find(button => button.textContent?.includes('/dooray'))?.click());
    await page.waitForFunction(() => document.querySelector('.skill-readonly .automation-message')?.textContent?.includes('두레이 계정 연결'));
    await page.click('#skill-tab-personal');
    assert.equal(await page.$eval('form input[pattern]', node => (node as HTMLInputElement).value), 'draft-command');
    assert.equal(await page.$eval('form textarea', node => (node as HTMLTextAreaElement).value), 'Unsaved private draft instructions.');

    const beforeReconnect = f.candidateRequests;
    f.activeTools.add('dooray_search');
    f.context.changed('dooray', f.bot.id);
    await waitUntil(() => f.candidateRequests > beforeReconnect, 'live restored-candidate refresh');
    await page.click('#skill-tab-builtin');
    await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>('.automation-list button')].find(button => button.textContent?.includes('/dooray'))?.click());
    await page.waitForFunction(() => document.querySelector('.skill-readonly h3')?.textContent === '/dooray' && !document.querySelector('.skill-readonly .automation-message')?.textContent?.includes('두레이 계정 연결'));
    await page.click('#skill-tab-personal');
    assert.equal(await page.$eval('form input[pattern]', node => (node as HTMLInputElement).value), 'draft-command');
    assert.equal(await page.$eval('form textarea', node => (node as HTMLTextAreaElement).value), 'Unsaved private draft instructions.');
    assert.equal(f.submissions.length, 0, 'live availability changes only refresh candidates, not submit an unsaved personal draft');
    assert.deepEqual(pageErrors, []);
  });

  await t.test('reviewed folder imports require confirmation, preserve unsaved edits and copy only the chosen scope', async () => {
    const source = path.join(f.store.root, 'external');
    await mkdir(path.join(source, 'daily'), { recursive: true });
    await writeFile(path.join(source, 'daily', 'SKILL.md'), '---\nname: daily\nscope: global\n---\n매일 새 공고를 확인한다.\n');
    await page.setViewport({ width: 1280, height: 850 });
    await page.click('.skill-files-management summary');
    await page.type('.skill-files-controls input[placeholder]', source);
    await page.click('.skill-files-controls .automation-actions:last-of-type button');
    await page.waitForSelector('.skill-files-list button');
    await page.click('.skill-files-list button');
    await page.waitForSelector('.skill-file-detail select');
    await page.select('.skill-file-detail select', 'current');
    assert.match(await page.$eval('.skill-file-detail pre', node => node.textContent ?? ''), /매일 새 공고/);
    for (const width of [1280, 390]) {
      await page.setViewport({ width, height: 850 });
      await page.$eval('.skill-file-detail', node => node.scrollIntoView({ block: 'center' }));
      assert.ok(await page.$eval('.skill-files-management', node => node.scrollWidth <= node.clientWidth + 1));
      if (process.env.SKILL_EVIDENCE_DIR) {
        await mkdir(process.env.SKILL_EVIDENCE_DIR, { recursive: true });
        await writeFile(path.join(process.env.SKILL_EVIDENCE_DIR, `skill-folder-${width}.png`), await page.screenshot());
      }
    }
    page.once('dialog', dialog => dialog.dismiss());
    await page.click('.skill-file-detail button');
    assert.equal(f.automation.api.getSkillByName('daily'), undefined);
    page.once('dialog', dialog => dialog.accept());
    await page.click('.skill-file-detail button');
    await page.waitForFunction(() => document.querySelector('.automation-list')?.textContent?.includes('/daily'));
    assert.deepEqual(f.automation.api.getSkillByName('daily')?.sessionIds, [f.bot.id]);
    assert.ok((await readFile(path.join(f.store.root, 'skills', 'daily', 'SKILL.md'), 'utf8')).includes(f.bot.id));
    assert.equal(await page.$eval('form input[pattern]', node => (node as HTMLInputElement).value), 'draft-command');
    assert.equal(f.submissions.length, 0);
    assert.deepEqual(pageErrors, []);
  });

  await t.test('saving an older draft preserves both the current revision and the editor contents', async () => {
    page.once('dialog', dialog => dialog.accept());
    await page.evaluate(() => [...document.querySelectorAll<HTMLButtonElement>('.automation-list button')].find(button => button.textContent?.includes('/daily'))!.click());
    await page.waitForFunction(() => document.querySelector<HTMLInputElement>('form input[pattern]')?.value === 'daily');
    await page.type('form textarea', 'draft');
    const skill = f.automation.api.getSkillByName('daily')!;
    const response = await fetch(`${f.url}/api/skills/${skill.id}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ updatedAt: skill.updatedAt, instructions: 'New revision' }),
    });
    assert.equal(response.status, 200);
    await page.click('form button[type=submit]');
    await page.waitForFunction(() => document.body.textContent?.includes('편집 중 스킬이 변경'));
    assert.match(await page.$eval('form textarea', node => (node as HTMLTextAreaElement).value), /draft/);
    assert.equal(f.automation.api.getSkillByName('daily')?.instructions, 'New revision');
  });

  await t.test('ComposerPickers distinguishes an unknown command from an unavailable skill and clears its SSE hint after recovery', async () => {
    await page.goto(`${f.url}/?composer`);
    await page.waitForFunction(() => document.querySelector('#composer-skills')?.textContent?.includes('dooray'));
    const commands = await page.$eval('#composer-skills', node => node.textContent?.split(',') ?? []);
    assert.ok(commands.includes('contribute-issue') && commands.includes('contribute-pr'));
    await page.click('#composer');
    await page.type('#composer', '/nope ');
    await page.waitForFunction(() => document.querySelector('.skill-command-hint')?.textContent?.includes('미등록 명령'));
    const unknown = await page.$eval('.skill-command-hint', node => node.textContent ?? '');
    assert.match(unknown, /미등록 명령.*일반 텍스트로 전송/);
    assert.equal(f.submissions.length, 0, 'an unknown slash command remains unsent while composing');

    await page.$eval('#composer', node => (node as HTMLTextAreaElement).select());
    await page.type('#composer', '/dooray');
    await page.waitForFunction(() => [...document.querySelectorAll('.composer-picker-menu [data-choice]')].some(choice => choice.textContent?.includes('/dooray')));
    await page.keyboard.press('Space');

    await waitUntil(() => f.streams.size > 0, 'ComposerPickers activity stream');
    const beforeUnavailable = f.candidateRequests;
    f.activeTools.delete('dooray_search');
    f.context.changed('dooray', f.bot.id);
    await waitUntil(() => f.candidateRequests > beforeUnavailable, 'SSE-driven Dooray candidate refresh');
    await page.waitForFunction(() => {
      return document.querySelector('.skill-command-hint')?.textContent?.includes('/dooray:');
    });
    const unavailable = await page.$eval('.skill-command-hint', node => node.textContent ?? '');
    assert.match(unavailable, /\/dooray:.*두레이 계정 연결/);
    assert.doesNotMatch(await page.$eval('#composer-skills', node => node.textContent ?? ''), /dooray/);
    assert.equal(f.submissions.length, 0, 'an unavailable command is not submitted during composition');

    const evidenceDir = process.env.SKILL_EVIDENCE_DIR;
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      await writeFile(path.join(evidenceDir, 'composer.png'), await page.screenshot({ fullPage: true }));
    }

    const beforeRecovery = f.candidateRequests;
    f.activeTools.add('dooray_search');
    f.context.changed('dooray', f.bot.id);
    await waitUntil(() => f.candidateRequests > beforeRecovery, 'SSE-driven Dooray recovery refresh');
    await page.waitForFunction(() => document.querySelector('#composer-skills')?.textContent?.includes('dooray') && !document.querySelector('.skill-command-hint'));
    assert.equal(await page.$eval('#composer', node => (node as HTMLTextAreaElement).value), '/dooray ');
    assert.equal(f.submissions.length, 0);
    assert.deepEqual(pageErrors, []);

    if (evidenceDir) {
      const states = await page.evaluate(() => ({
        input: (document.querySelector('#composer') as HTMLTextAreaElement | null)?.value ?? '',
        composerText: document.querySelector('.skill-command-hint')?.textContent ?? '',
        selectableSkills: document.querySelector('#composer-skills')?.textContent,
      }));
      await writeFile(path.join(evidenceDir, 'composer-automation.json'), JSON.stringify({
        url: page.url(),
        steps: [
          { action: 'type', selector: '#composer', input: '/nope ', result: unknown },
          { action: 'wait', selector: '.skill-command-hint', input: '/dooray ', result: unavailable },
          { action: 'wait', selector: '#composer-skills', result: states },
        ],
        candidateRequests: f.candidateRequests,
        submittedTurns: f.submissions.length,
      }, null, 2));
    }
  });
});
