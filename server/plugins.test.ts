import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import { FeatureError, type FeatureContext } from './feature-context.js';
import { installConnectors } from './connectors.js';
import { installPlugins, pluginGitRef, pluginGitUrl, type PluginSkillApi } from './plugins.js';
import type { Skill } from '../shared/automation.js';
import type { ConnectorInfo } from '../shared/connectors.js';
import type { PluginPackage, PluginPreview } from '../shared/plugins.js';

/** In-memory stand-in for automation's owned-skill API with the same ownership rules. */
function skillApi(): PluginSkillApi & { skills: Map<string, Skill> } {
  const skills = new Map<string, Skill>();
  return {
    skills,
    validateSkill(input) {
      const value = input as { name: string; instructions: string; requirements?: string; approvalBoundaries?: string };
      if (!/^[a-z][a-z0-9-]*$/.test(value.name) || !value.instructions.trim()) throw new FeatureError(400, 'invalid skill');
      return { name: value.name, instructions: value.instructions.trim(), requirements: value.requirements ?? '', approvalBoundaries: value.approvalBoundaries ?? '' };
    },
    upsertOwnedSkill(owner, input) {
      const existing = skills.get(input.name);
      if (existing && existing.owner !== owner) throw new FeatureError(409, 'held');
      const skill: Skill = { id: existing?.id ?? input.name, name: input.name, instructions: input.instructions, requirements: input.requirements ?? '', approvalBoundaries: input.approvalBoundaries ?? '', enabled: true, sessionIds: null, steps: [], createdAt: '', updatedAt: '', owner };
      skills.set(input.name, skill);
      return skill;
    },
    removeOwnedSkills(owner, name) {
      let count = 0;
      for (const skill of [...skills.values()]) if (skill.owner === owner && (name === undefined || skill.name === name)) { skills.delete(skill.name); count++; }
      return count;
    },
    listOwnedSkills: owner => [...skills.values()].filter(skill => skill.owner === owner),
    getSkillByName: name => skills.get(name),
  };
}

async function fixture(t: { after(fn: () => Promise<void>): void }) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-plugins-'));
  const store = new Store(path.join(root, 'state')), app = express(), values = new Map<string, unknown>();
  const context = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(), changed() {},
  } as unknown as FeatureContext;
  app.use(express.json());
  const connectors = installConnectors(context, { async get<T>(id: string) { return values.get(id) as T | undefined; }, async set(id, value) { values.set(id, value); }, async delete(id) { values.delete(id); } });
  const skills = skillApi();
  const plugins = installPlugins(context, connectors, () => skills);
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(async () => {
    plugins.close(); await connectors.close();
    const closed = Promise.withResolvers<void>();
    server.close(error => error ? closed.reject(error) : closed.resolve());
    await closed.promise; store.close(); await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const request = async <T>(url: string, method = 'GET', body?: unknown): Promise<{ status: number; body: T }> => {
    const response = await fetch(base + url, { method, ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) });
    return { status: response.status, body: await response.json() as T };
  };
  const packageDir = path.join(root, 'package');
  await mkdir(path.join(packageDir, 'skills'), { recursive: true });
  return { request, skills, values, packageDir };
}

test('plugin packages install, update, and remove only their own connectors and skills', async t => {
  const { request, skills, packageDir } = await fixture(t);
  const manifest = (version: string, connectors: unknown[], skillList: unknown[]) => writeFile(path.join(packageDir, 'my-bot-plugin.json'), JSON.stringify({ name: 'team-kit', version, description: 'Synthetic kit', connectors, skills: skillList }));
  await writeFile(path.join(packageDir, 'skills', 'triage.md'), '---\nname: triage\n---\nTriage incoming issues carefully.');
  await manifest('1.0.0', [
    { key: 'tracker', catalogId: 'notion', recipeId: 'oauth', instructions: 'Use the platform team.' },
    { key: 'internal', name: 'Internal', transport: 'http', url: 'https://internal.example.test/mcp', auth: 'headers' },
  ], [{ name: 'triage', path: 'skills/triage.md' }, { name: 'standup', instructions: 'Summarize yesterday.' }]);
  const user = await request<ConnectorInfo>('/api/connectors', 'POST', { name: 'Mine', transport: 'http', url: 'https://mine.example.test/mcp', auth: 'none' });
  assert.equal(user.status, 201);
  skills.upsertOwnedSkill('user', { name: 'personal', instructions: 'Mine.' });

  const first = await request<PluginPreview>('/api/plugins/preview', 'POST', { source: { type: 'local', path: packageDir } });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.items.map(item => [item.kind, item.key, item.action]), [['connector', 'tracker', 'create'], ['connector', 'internal', 'create'], ['skill', 'triage', 'create'], ['skill', 'standup', 'create']]);
  assert.match(first.body.revision, /^sha256:/);
  const installed = await request<PluginPackage>('/api/plugins/apply', 'POST', { previewId: first.body.previewId });
  assert.equal(installed.status, 200);
  assert.equal((await request('/api/plugins/apply', 'POST', { previewId: first.body.previewId })).status, 410);
  const listed = (await request<{ connectors: ConnectorInfo[] }>('/api/connectors')).body.connectors;
  const tracker = listed.find(item => item.name === 'Notion')!;
  assert.deepEqual([tracker.url, tracker.owner, tracker.instructions], ['https://mcp.notion.com/mcp', `plugin:${installed.body.id}`, 'Use the platform team.']);
  assert.equal(skills.skills.get('triage')!.instructions, 'Triage incoming issues carefully.');
  assert.equal((await request(`/api/connectors/${tracker.id}`, 'DELETE')).status, 409);

  await writeFile(path.join(packageDir, 'skills', 'triage.md'), 'Triage with severity labels.');
  await manifest('1.1.0', [
    { key: 'tracker', catalogId: 'notion', recipeId: 'oauth', instructions: 'Use the platform team.' },
    { key: 'errors', catalogId: 'github', recipeId: 'login' },
  ], [{ name: 'triage', path: 'skills/triage.md' }]);
  const update = await request<PluginPreview>(`/api/plugins/${installed.body.id}/preview-update`, 'POST', {});
  assert.deepEqual(update.body.items.map(item => [item.key, item.action]), [['tracker', 'unchanged'], ['errors', 'create'], ['internal', 'remove'], ['triage', 'update'], ['standup', 'remove']]);
  assert.equal(update.body.previousRevision, first.body.revision);
  const updated = await request<PluginPackage>('/api/plugins/apply', 'POST', { previewId: update.body.previewId });
  assert.equal(updated.body.version, '1.1.0');
  assert.deepEqual(updated.body.connectors.map(item => item.key), ['tracker', 'errors']);
  assert.equal(updated.body.connectors[0].connectorId, tracker.id);
  assert.deepEqual([...skills.skills.keys()].sort(), ['personal', 'triage']);
  assert.equal(skills.skills.get('triage')!.instructions, 'Triage with severity labels.');

  const removal = await request<{ connectors: { name: string }[]; skills: string[] }>(`/api/plugins/${installed.body.id}/removal`);
  assert.deepEqual([removal.body.connectors.map(item => item.name).sort(), removal.body.skills], [['GitHub', 'Notion'], ['triage']]);
  assert.equal((await request(`/api/plugins/${installed.body.id}`, 'DELETE')).status, 200);
  const remaining = (await request<{ connectors: ConnectorInfo[] }>('/api/connectors')).body.connectors;
  assert.deepEqual(remaining.map(item => item.name), ['Mine']);
  assert.deepEqual([...skills.skills.keys()], ['personal']);
  assert.deepEqual((await request<{ packages: unknown[] }>('/api/plugins')).body.packages, []);
});

test('plugin previews block skill name conflicts, container connectors need consent, and files cannot escape the package', async t => {
  const { request, skills, packageDir } = await fixture(t);
  skills.upsertOwnedSkill('user', { name: 'triage', instructions: 'User owned.' });
  await writeFile(path.join(packageDir, 'my-bot-plugin.json'), JSON.stringify({ name: 'kit', version: '1', skills: [{ name: 'triage', instructions: 'Package.' }], connectors: [{ key: 'box', name: 'Box', transport: 'stdio', auth: 'none', image: 'example/mcp:1', command: [] }] }));
  const preview = await request<PluginPreview>('/api/plugins/preview', 'POST', { source: { type: 'local', path: packageDir } });
  assert.equal(preview.body.blocked.length, 1);
  assert.equal(preview.body.containerConnectors, 1);
  assert.equal((await request('/api/plugins/apply', 'POST', { previewId: preview.body.previewId, containerConsent: true })).status, 409);
  assert.equal(skills.skills.get('triage')!.owner, 'user');
  skills.removeOwnedSkills('user');
  const retry = await request<PluginPreview>('/api/plugins/preview', 'POST', { source: { type: 'local', path: packageDir } });
  assert.equal((await request('/api/plugins/apply', 'POST', { previewId: retry.body.previewId })).status, 400);
  assert.equal((await request('/api/plugins/apply', 'POST', { previewId: retry.body.previewId, containerConsent: true })).status, 200);

  const outside = path.join(path.dirname(packageDir), 'outside.md');
  await writeFile(outside, 'secret');
  await symlink(outside, path.join(packageDir, 'skills', 'link.md'));
  await writeFile(path.join(packageDir, 'my-bot-plugin.json'), JSON.stringify({ name: 'kit2', version: '1', skills: [{ name: 'leak', path: 'skills/link.md' }] }));
  assert.equal((await request('/api/plugins/preview', 'POST', { source: { type: 'local', path: packageDir } })).status, 400);
  await writeFile(path.join(packageDir, 'my-bot-plugin.json'), JSON.stringify({ name: 'kit2', version: '1', skills: [{ name: 'leak', path: '../outside.md' }] }));
  assert.equal((await request('/api/plugins/preview', 'POST', { source: { type: 'local', path: packageDir } })).status, 400);
  assert.equal((await request('/api/plugins/preview', 'POST', { source: { type: 'local', path: 'relative/dir' } })).status, 400);
});

test('git sources accept only credential-free remote URLs and safe refs', () => {
  for (const url of ['https://github.com/example/kit.git', 'ssh://git@github.com/example/kit.git', 'git@github.com:example/kit.git']) assert.equal(pluginGitUrl(url), url);
  for (const url of ['https://user:token@github.com/x.git', 'https://token@github.com/x.git', 'file:///tmp/repo', 'ext::sh -c id', '--upload-pack=id', '/tmp/repo', 'https://github.com/a b']) assert.throws(() => pluginGitUrl(url));
  assert.equal(pluginGitRef(undefined), 'HEAD');
  assert.equal(pluginGitRef('v1.2.0'), 'v1.2.0');
  for (const ref of ['--force', 'a..b', 'refs heads']) assert.throws(() => pluginGitRef(ref));
});
