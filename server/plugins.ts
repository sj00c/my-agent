import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { automationApi, type AutomationApi, type TemplateSkillInput } from './automation.js';
import type { ConnectorSpec, ConnectorsService } from './connectors.js';
import { FeatureError, route, type FeatureContext, type FeatureService } from './feature-context.js';
import { decodeWorkspaceText, readWorkspaceFile } from './files.js';
import { pluginManifestFile, type PluginPackage, type PluginPreview, type PluginPreviewItem, type PluginRemovalPreview, type PluginSource } from '../shared/plugins.js';

/** Skill operations plugins need; production uses automationApi(context). */
export type PluginSkillApi = Pick<AutomationApi, 'validateSkill' | 'upsertOwnedSkill' | 'removeOwnedSkills' | 'listOwnedSkills' | 'getSkillByName'>;

const manifestSchema = z.object({
  name: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'name은 소문자·숫자·하이픈 64자 이하여야 합니다.'),
  version: z.string().regex(/^[0-9A-Za-z][0-9A-Za-z.+-]{0,39}$/, 'version 형식이 올바르지 않습니다.'),
  description: z.string().max(1000).default(''),
  connectors: z.array(z.looseObject({ key: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'connector key는 소문자 슬러그여야 합니다.') })).max(32).default([]),
  skills: z.array(z.object({
    name: z.string(), path: z.string().max(400).optional(), instructions: z.string().optional(),
    requirements: z.string().optional(), approvalBoundaries: z.string().optional(),
  })).max(64).default([]),
});
const recordSchema = z.object({
  id: z.string(), name: z.string(), version: z.string(), description: z.string(),
  source: z.discriminatedUnion('type', [z.object({ type: z.literal('local'), path: z.string() }), z.object({ type: z.literal('git'), url: z.string(), ref: z.string() })]),
  revision: z.string(), installedAt: z.string(), updatedAt: z.string(),
  connectors: z.array(z.object({ key: z.string(), connectorId: z.string(), name: z.string() })),
  skills: z.array(z.string()),
  connectorSpecs: z.record(z.string(), z.string()),
  skillHashes: z.record(z.string(), z.string()),
});
type PluginRecord = z.infer<typeof recordSchema>;
interface PackageContent {
  name: string; version: string; description: string; source: PluginSource; revision: string;
  connectors: { key: string; spec: ConnectorSpec; json: string }[];
  skills: { input: TemplateSkillInput; hash: string }[];
}
/** `packageId` is fixed at preview time so apply uses the ownership tag conflicts were checked against. */
interface StagedPreview { preview: PluginPreview; content: PackageContent; expires: number; packageId: string }

const previewLifetime = 15 * 60 * 1000;
const owner = (id: string) => `plugin:${id}`;

/** HTTPS/SSH remotes only; credentials come from the user's git configuration, never from the URL. */
export function pluginGitUrl(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 2048 || /[\s\0]/.test(value) || value.startsWith('-')) throw new FeatureError(400, '올바른 Git 저장소 URL을 입력하세요.');
  if (/^(https|ssh):\/\//i.test(value)) {
    let url: URL;
    try { url = new URL(value); } catch { throw new FeatureError(400, '올바른 Git 저장소 URL을 입력하세요.'); }
    if (url.password || (url.protocol === 'https:' && url.username)) throw new FeatureError(400, 'URL에 사용자 이름이나 토큰을 넣지 마세요. 기존 git 자격 증명(credential helper, SSH 키)이 사용됩니다.');
    return value;
  }
  if (/^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[A-Za-z0-9._~/-]+$/.test(value)) return value;
  throw new FeatureError(400, 'https://, ssh:// 또는 git@host:path 형식의 원격 저장소만 지원합니다. 로컬 폴더는 "로컬 폴더" 소스를 사용하세요.');
}
export function pluginGitRef(value: unknown): string {
  if (value === undefined || value === '') return 'HEAD';
  if (typeof value !== 'string' || !/^[A-Za-z0-9._/-]{1,200}$/.test(value) || value.startsWith('-') || value.includes('..')) throw new FeatureError(400, '브랜치, 태그 또는 커밋 SHA 형식이 올바르지 않습니다.');
  return value;
}
function runGit(args: string[], cwd: string): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  const child = spawn('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'protocol.file.allow=never', '-c', 'protocol.ext.allow=never', '-c', 'advice.detachedHead=false', ...args], {
    cwd, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' },
  });
  let stdout = '', stderr = '';
  child.stdout.on('data', chunk => { if (stdout.length < 4096) stdout += chunk; });
  child.stderr.on('data', chunk => { if (stderr.length < 4096) stderr += chunk; });
  const timer = setTimeout(() => child.kill('SIGKILL'), 120000);
  child.once('error', () => { clearTimeout(timer); reject(new FeatureError(500, 'git을 실행할 수 없습니다. Xcode Command Line Tools 또는 git 설치를 확인하세요.')); });
  child.once('close', code => {
    clearTimeout(timer);
    if (code === 0) resolve(stdout.trim());
    else reject(new FeatureError(502, `git ${args[0]} 실패: ${stderr.trim().split('\n').slice(-3).join(' ').slice(0, 500) || '시간 초과 또는 접근 거부'}`));
  });
  return promise;
}

export function installPlugins(context: FeatureContext, connectors: ConnectorsService, skills: () => PluginSkillApi = () => automationApi(context)): FeatureService {
  const { app, store } = context;
  store.db.exec('CREATE TABLE IF NOT EXISTS feature_plugins (id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, data TEXT NOT NULL)');
  const previews = new Map<string, StagedPreview>();
  let busy = false;
  const records = (): PluginRecord[] => (store.db.prepare('SELECT data FROM feature_plugins ORDER BY name').all() as { data: string }[]).map(entry => recordSchema.parse(JSON.parse(entry.data)));
  function record(id: string): PluginRecord {
    const entry = store.db.prepare('SELECT data FROM feature_plugins WHERE id = ?').get(id) as { data: string } | undefined;
    if (!entry) throw new FeatureError(404, '플러그인을 찾을 수 없습니다.');
    return recordSchema.parse(JSON.parse(entry.data));
  }
  function save(item: PluginRecord): void {
    store.db.prepare('INSERT INTO feature_plugins (id, name, data) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data').run(item.id, item.name, JSON.stringify(item));
    context.changed('plugins');
  }
  function publicPackage(item: PluginRecord): PluginPackage {
    return {
      id: item.id, name: item.name, version: item.version, description: item.description, source: item.source, revision: item.revision,
      installedAt: item.installedAt, updatedAt: item.updatedAt, skills: item.skills,
      connectors: item.connectors.map(entry => ({ ...entry, name: connectors.describe(entry.connectorId)?.name ?? entry.name })),
    };
  }
  /** Reads the manifest and skill files through descriptor-safe, no-symlink helpers. */
  function readPackage(root: string, source: PluginSource, revision: string | undefined): PackageContent {
    const read = (relative: string, limit: number): { text: string; bytes: Buffer } => {
      let bytes: Buffer;
      try { bytes = readWorkspaceFile(root, relative, limit).bytes; } catch { throw new FeatureError(400, `${relative}: 패키지 안의 일반 파일(심볼릭 링크 불가, ${Math.floor(limit / 1024)}KB 이하)이어야 합니다.`); }
      const text = decodeWorkspaceText(bytes);
      if (text === null) throw new FeatureError(400, `${relative}: UTF-8 텍스트 파일이 아닙니다.`);
      return { text, bytes };
    };
    const hash = createHash('sha256');
    const manifestFile = read(pluginManifestFile, 256 * 1024);
    hash.update(manifestFile.bytes);
    let json: unknown;
    try { json = JSON.parse(manifestFile.text); } catch { throw new FeatureError(400, `${pluginManifestFile}가 올바른 JSON이 아닙니다.`); }
    const parsed = manifestSchema.safeParse(json);
    if (!parsed.success) throw new FeatureError(400, `${pluginManifestFile}: ${z.prettifyError(parsed.error).slice(0, 800)}`);
    const manifest = parsed.data;
    const keys = new Set<string>();
    const connectorItems = manifest.connectors.map(({ key, ...definition }) => {
      if (keys.has(key)) throw new FeatureError(400, `connector key "${key}"가 중복됩니다.`);
      keys.add(key);
      let spec: ConnectorSpec;
      try { spec = connectors.validateSpec(definition, true); } catch (error) { throw new FeatureError(400, `connector "${key}": ${error instanceof Error ? error.message : '잘못된 정의'}`); }
      return { key, spec, json: JSON.stringify(spec) };
    });
    const names = new Set<string>();
    const skillItems = manifest.skills.map(definition => {
      if (names.has(definition.name)) throw new FeatureError(400, `skill "${definition.name}"가 중복됩니다.`);
      names.add(definition.name);
      if ((definition.path === undefined) === (definition.instructions === undefined)) throw new FeatureError(400, `skill "${definition.name}": path 또는 instructions 중 하나만 지정하세요.`);
      let instructions = definition.instructions ?? '';
      if (definition.path !== undefined) {
        const file = read(definition.path, 128 * 1024);
        hash.update(`\0${definition.path}\0`).update(file.bytes);
        instructions = file.text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
      }
      let input: TemplateSkillInput;
      try { input = skills().validateSkill({ name: definition.name, instructions, requirements: definition.requirements, approvalBoundaries: definition.approvalBoundaries }); } catch (error) { throw new FeatureError(400, `skill "${definition.name}": ${error instanceof Error ? error.message : '잘못된 정의'}`); }
      return { input, hash: createHash('sha256').update(JSON.stringify(input)).digest('hex') };
    });
    return {
      name: manifest.name, version: manifest.version, description: manifest.description, source,
      revision: revision ?? `sha256:${hash.digest('hex').slice(0, 16)}`, connectors: connectorItems, skills: skillItems,
    };
  }
  async function load(source: PluginSource): Promise<PackageContent> {
    if (source.type === 'local') {
      let root: string;
      try { root = await realpath(source.path); } catch { throw new FeatureError(404, '로컬 폴더를 찾을 수 없습니다.'); }
      if (!(await stat(root)).isDirectory()) throw new FeatureError(400, '로컬 소스는 폴더여야 합니다.');
      return readPackage(root, { type: 'local', path: root }, undefined);
    }
    const root = await mkdtemp(path.join(tmpdir(), 'my-bot-plugin-'));
    try {
      await runGit(['init', '-q'], root);
      await runGit(['fetch', '--depth', '1', '--no-tags', '--no-recurse-submodules', '--', source.url, source.ref], root);
      await runGit(['checkout', '-q', '--detach', 'FETCH_HEAD'], root);
      const revision = await runGit(['rev-parse', 'HEAD'], root);
      return readPackage(root, source, revision);
    } finally { await rm(root, { recursive: true, force: true }); }
  }
  function describeSpec(spec: ConnectorSpec): string {
    return `${spec.transport === 'stdio' ? `컨테이너 ${spec.image} ${JSON.stringify(spec.command)}` : `${spec.transport.toUpperCase()} ${spec.url}`} · 인증 ${spec.auth}${spec.instructions ? ' · 지침 포함' : ''}`;
  }
  function conflictOf(name: string, packageId: string): string | undefined {
    const existing = skills().getSkillByName(name);
    if (!existing || existing.owner === owner(packageId)) return;
    return existing.owner ? `/${name} 이름을 다른 패키지(${existing.owner})가 사용 중입니다.` : `/${name} 이름의 사용자 스킬이 이미 있습니다. 이름을 바꾸거나 삭제한 뒤 다시 미리보기하세요.`;
  }
  function stage(content: PackageContent, existing: PluginRecord | undefined): PluginPreview {
    for (const [id, entry] of previews) if (entry.expires < Date.now()) previews.delete(id);
    if (previews.size >= 8) previews.delete(previews.keys().next().value!);
    const packageId = existing?.id ?? randomUUID();
    const items: PluginPreviewItem[] = [];
    for (const entry of content.connectors) {
      const previous = existing?.connectorSpecs[entry.key];
      items.push({ kind: 'connector', key: entry.key, name: entry.spec.name, action: previous === undefined ? 'create' : previous === entry.json ? 'unchanged' : 'update', detail: describeSpec(entry.spec) });
    }
    for (const entry of existing?.connectors ?? []) if (!content.connectors.some(item => item.key === entry.key)) items.push({ kind: 'connector', key: entry.key, name: connectors.describe(entry.connectorId)?.name ?? entry.name, action: 'remove', detail: '패키지에서 제거됨 · 저장된 자격 증명도 삭제됩니다' });
    for (const entry of content.skills) {
      const previous = existing?.skillHashes[entry.input.name];
      const conflict = conflictOf(entry.input.name, packageId);
      items.push({ kind: 'skill', key: entry.input.name, name: `/${entry.input.name}`, action: previous === undefined ? 'create' : previous === entry.hash ? 'unchanged' : 'update', detail: `${entry.input.instructions.length.toLocaleString()}자 지침`, ...(conflict ? { conflict } : {}) });
    }
    for (const name of existing?.skills ?? []) if (!content.skills.some(item => item.input.name === name)) items.push({ kind: 'skill', key: name, name: `/${name}`, action: 'remove', detail: '패키지에서 제거됨' });
    const previewId = randomUUID(), expires = Date.now() + previewLifetime;
    const preview: PluginPreview = {
      previewId, packageId: existing?.id ?? null, name: content.name, version: content.version, description: content.description,
      source: content.source, revision: content.revision, previousRevision: existing?.revision ?? null, items,
      containerConnectors: content.connectors.filter(entry => entry.spec.transport === 'stdio' && items.some(item => item.kind === 'connector' && item.key === entry.key && item.action !== 'unchanged')).length,
      blocked: items.flatMap(item => item.conflict ? [item.conflict] : []), expiresAt: new Date(expires).toISOString(),
    };
    previews.set(previewId, { preview, content, expires, packageId });
    return preview;
  }
  async function apply(previewId: string, containerConsent: boolean): Promise<PluginRecord> {
    const staged = previews.get(previewId);
    if (!staged || staged.expires < Date.now()) throw new FeatureError(410, '미리보기가 만료되었습니다. 다시 미리보기하세요.');
    const { preview, content, packageId } = staged;
    const existing = store.db.prepare('SELECT data FROM feature_plugins WHERE id = ?').get(packageId) as { data: string } | undefined;
    const before = existing ? recordSchema.parse(JSON.parse(existing.data)) : undefined;
    if ((before?.revision ?? null) !== preview.previousRevision || (!before && store.db.prepare('SELECT id FROM feature_plugins WHERE name = ?').get(content.name))) throw new FeatureError(409, '미리보기 이후 설치 상태가 바뀌었습니다. 다시 미리보기하세요.');
    if (preview.containerConnectors && !containerConsent) throw new FeatureError(400, '컨테이너 커넥터가 포함되어 있습니다. 격리 실행에 동의해야 설치할 수 있습니다.');
    const conflicts = content.skills.flatMap(entry => conflictOf(entry.input.name, packageId) ?? []);
    if (conflicts.length) throw new FeatureError(409, conflicts.join(' '));
    previews.delete(previewId);
    const tag = owner(packageId), stamp = new Date().toISOString();
    const item: PluginRecord = before ?? { id: packageId, name: content.name, version: content.version, description: content.description, source: content.source, revision: '', installedAt: stamp, updatedAt: stamp, connectors: [], skills: [], connectorSpecs: {}, skillHashes: {} };
    let complete = false;
    try {
      for (const entry of content.connectors) {
        const mapped = item.connectors.find(connector => connector.key === entry.key);
        if (mapped && connectors.describe(mapped.connectorId)) {
          if (item.connectorSpecs[entry.key] !== entry.json) await connectors.updateOwned(tag, mapped.connectorId, entry.spec);
          mapped.name = entry.spec.name;
        } else {
          const connectorId = connectors.createOwned(tag, entry.spec);
          item.connectors = [...item.connectors.filter(connector => connector.key !== entry.key), { key: entry.key, connectorId, name: entry.spec.name }];
        }
        item.connectorSpecs[entry.key] = entry.json;
      }
      for (const mapped of [...item.connectors]) {
        if (content.connectors.some(entry => entry.key === mapped.key)) continue;
        if (connectors.describe(mapped.connectorId)) await connectors.removeOwned(tag, mapped.connectorId);
        item.connectors = item.connectors.filter(connector => connector.key !== mapped.key);
        delete item.connectorSpecs[mapped.key];
      }
      for (const entry of content.skills) {
        skills().upsertOwnedSkill(tag, entry.input);
        if (!item.skills.includes(entry.input.name)) item.skills.push(entry.input.name);
        item.skillHashes[entry.input.name] = entry.hash;
      }
      for (const name of [...item.skills]) {
        if (content.skills.some(entry => entry.input.name === name)) continue;
        skills().removeOwnedSkills(tag, name);
        item.skills = item.skills.filter(skill => skill !== name);
        delete item.skillHashes[name];
      }
      Object.assign(item, { name: content.name, version: content.version, description: content.description, source: content.source, revision: content.revision, updatedAt: new Date().toISOString() });
      complete = true;
    } finally {
      // A partial failure keeps ownership records so removal still finds every package-owned item.
      if (!complete) item.revision = before?.revision ?? 'incomplete';
      save(item);
    }
    return item;
  }
  function removal(item: PluginRecord): PluginRemovalPreview {
    const tag = owner(item.id);
    return {
      connectors: connectors.ownedIds(tag).map(id => ({ id, name: connectors.describe(id)?.name ?? id })),
      skills: skills().listOwnedSkills(tag).map(skill => skill.name),
    };
  }
  async function exclusive<T>(action: () => Promise<T>): Promise<T> {
    if (busy) throw new FeatureError(409, '다른 플러그인 작업이 진행 중입니다.');
    busy = true;
    try { return await action(); } finally { busy = false; }
  }
  function sourceInput(value: unknown): PluginSource {
    const parsed = z.discriminatedUnion('type', [
      z.object({ type: z.literal('local'), path: z.string().max(4096) }),
      z.object({ type: z.literal('git'), url: z.string(), ref: z.string().optional() }),
    ]).safeParse(value);
    if (!parsed.success) throw new FeatureError(400, '소스는 로컬 폴더 경로 또는 Git URL이어야 합니다.');
    if (parsed.data.type === 'local') {
      if (!path.isAbsolute(parsed.data.path) || parsed.data.path.includes('\0')) throw new FeatureError(400, '로컬 폴더는 절대 경로로 입력하세요.');
      return { type: 'local', path: parsed.data.path };
    }
    return { type: 'git', url: pluginGitUrl(parsed.data.url), ref: pluginGitRef(parsed.data.ref) };
  }

  app.use('/api/plugins', route((req, _res, next) => {
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && (!req.is('application/json') || !req.body || typeof req.body !== 'object' || Array.isArray(req.body))) throw new FeatureError(400, 'A JSON object is required.');
    next();
  }));
  app.get('/api/plugins', route((_req, res) => {
    res.set('Cache-Control', 'no-store').json({ packages: records().map(publicPackage), manifestFile: pluginManifestFile });
  }));
  app.post('/api/plugins/preview', route(async (req, res) => {
    const content = await load(sourceInput(req.body.source));
    const existingRow = store.db.prepare('SELECT data FROM feature_plugins WHERE name = ?').get(content.name) as { data: string } | undefined;
    res.json(stage(content, existingRow ? recordSchema.parse(JSON.parse(existingRow.data)) : undefined));
  }));
  app.post('/api/plugins/:id/preview-update', route(async (req, res) => {
    const item = record(String(req.params.id));
    const source: PluginSource = item.source.type === 'git' ? { ...item.source, ref: req.body.ref === undefined ? item.source.ref : pluginGitRef(req.body.ref) } : item.source;
    const content = await load(source);
    if (content.name !== item.name) throw new FeatureError(409, `소스의 패키지 이름(${content.name})이 설치된 패키지(${item.name})와 다릅니다.`);
    res.json(stage(content, item));
  }));
  app.post('/api/plugins/apply', route(async (req, res) => {
    if (typeof req.body.previewId !== 'string') throw new FeatureError(400, 'previewId가 필요합니다.');
    const item = await exclusive(() => apply(req.body.previewId, req.body.containerConsent === true));
    res.json(publicPackage(item));
  }));
  app.get('/api/plugins/:id/removal', route((req, res) => {
    res.set('Cache-Control', 'no-store').json(removal(record(String(req.params.id))));
  }));
  app.delete('/api/plugins/:id', route(async (req, res) => {
    const item = record(String(req.params.id));
    const result = await exclusive(async () => {
      const owned = removal(item), tag = owner(item.id);
      for (const connector of owned.connectors) await connectors.removeOwned(tag, connector.id);
      const removedSkills = skills().removeOwnedSkills(tag);
      store.db.prepare('DELETE FROM feature_plugins WHERE id = ?').run(item.id);
      context.changed('plugins');
      return { connectors: owned.connectors.length, skills: removedSkills };
    });
    res.json({ removed: result });
  }));
  return { close() { previews.clear(); } };
}
