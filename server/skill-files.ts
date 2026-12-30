import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, readdirSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { parseDocument, stringify } from 'yaml';
import { z } from 'zod';
import type { Skill } from '../shared/automation.js';
import { FeatureError, route, type FeatureContext } from './feature-context.js';
import { redactTokenPatterns } from './secrets.js';

const limit = 1024 * 1024;
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const command = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/).refine(name => !/^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(name));
const scopes = z.array(z.string().min(1).max(200)).max(100).nullable();
const header = z.strictObject({
  name: command, description: z.string().max(1000).optional(), requirements: z.string().max(8000).default(''),
  approvalBoundaries: z.string().max(8000).default(''), enabled: z.boolean().default(true),
  scope: z.union([z.literal('global'), scopes]).default([]),
  steps: z.array(z.strictObject({ action: z.string().trim().min(1).max(100), detail: z.string().trim().min(1).max(4000) })).max(500).default([]),
});
function checkText(value: string) {
  if (redactTokenPatterns(value) !== value || /(?:비밀번호|암호|인증키|토큰)\s*[:=]\s*\S|https?:\/\/[^\s/]+:[^\s/]+@/i.test(value)) {
    throw new FeatureError(400, '스킬에 자격증명을 저장할 수 없습니다. 비밀값 참조만 사용하세요.');
  }
}
function encode(skill: Skill) {
  const { name, requirements, approvalBoundaries, steps, enabled, sessionIds, instructions } = skill;
  if (!command.safeParse(name).success) throw new FeatureError(400, '폴더로 사용할 수 없는 스킬 이름입니다.');
  const meta = { name, description: instructions.split('\n')[0]!.slice(0, 160), requirements, approvalBoundaries, scope: sessionIds ?? 'global', enabled, steps };
  const text = `---\n${stringify(meta, { lineWidth: 0 })}---\n\n${instructions}\n`;
  if (Buffer.byteLength(text) > limit) throw new FeatureError(413, '스킬 파일은 1 MiB까지 저장할 수 있습니다.');
  checkText(text);
  return text;
}
function decode(name: string, text: string) {
  const match = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(text.replace(/\r\n/g, '\n'));
  if (!match) throw new FeatureError(400, 'SKILL.md 상단에 ---로 구분한 YAML 정보가 필요합니다.');
  const doc = parseDocument(match[1]!, { schema: 'core', strict: true, prettyErrors: false });
  if (doc.errors.length || doc.warnings.length) throw new FeatureError(400, 'YAML 정보를 확인하세요.');
  const fields = header.safeParse(doc.toJS({ maxAliasCount: 0 }));
  const instructions = match[2]!.trim();
  if (!fields.success || fields.data.name !== name || !instructions || instructions.length > 24000) throw new FeatureError(400, '폴더 이름, 스킬 정보 또는 지침 길이를 확인하세요.');
  const { scope, description, ...data } = fields.data;
  checkText(text);
  for (const value of [description ?? '', data.requirements, data.approvalBoundaries, ...data.steps.flatMap(step => [step.action, step.detail])]) checkText(value);
  return { ...data, instructions, sessionIds: scope === 'global' ? null : scope, digest: digest(text) };
}
function directory(value: unknown, create = false): string {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0') || path.resolve(value) === path.parse(value).root) throw new FeatureError(400, '스킬 폴더의 절대 경로를 지정하세요.');
  if (create) mkdirSync(value, { recursive: true, mode: 0o700 });
  if (!lstatSync(value, { throwIfNoEntry: false })?.isDirectory()) throw new FeatureError(400, '실제 디렉터리를 지정하세요. 심볼릭 링크는 사용할 수 없습니다.');
  return realpathSync(value);
}
function location(root: string, name: string) {
  if (!command.safeParse(name).success) throw new FeatureError(400, '잘못된 스킬 폴더 이름입니다.');
  const folder = path.join(root, name);
  const stats = lstatSync(folder, { throwIfNoEntry: false });
  if (stats && !stats.isDirectory()) throw new FeatureError(409, '스킬 폴더가 일반 디렉터리가 아닙니다.');
  return path.join(folder, 'SKILL.md');
}
function read(file: string) {
  const unsafe = () => new FeatureError(400, '일반 파일만 읽을 수 있습니다(최대 1 MiB, 링크 제외).');
  const before = lstatSync(file, { throwIfNoEntry: false });
  if (!before) return;
  if (!before.isFile() || before.nlink !== 1 || before.size > limit) throw unsafe();
  let descriptor: number;
  try {
    const noFollow = process.platform === 'win32' ? 0 : constants.O_NOFOLLOW ?? 0;
    const nonBlock = process.platform === 'win32' ? 0 : constants.O_NONBLOCK ?? 0;
    descriptor = openSync(file, constants.O_RDONLY | noFollow | nonBlock);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw unsafe();
  }
  try {
    const stat = fstatSync(descriptor);
    const current = lstatSync(file, { throwIfNoEntry: false });
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit || !current?.isFile() || current.nlink !== 1 || current.dev !== stat.dev || current.ino !== stat.ino) throw unsafe();
    if (before.dev !== stat.dev || before.ino !== stat.ino) throw unsafe();
    const bytes = Buffer.alloc(stat.size + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(descriptor, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    const after = fstatSync(descriptor);
    if (size !== stat.size || after.nlink !== 1 || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs) throw unsafe();
    return bytes.toString('utf8', 0, size);
  } catch (error) {
    if (error instanceof FeatureError) throw error;
    throw unsafe();
  } finally { closeSync(descriptor); }
}
function write(file: string, content: string) {
  const folder = path.dirname(file);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const temp = path.join(folder, `.${randomUUID()}.tmp`);
  writeFileSync(temp, content, { flag: 'wx', mode: 0o600 });
  try { renameSync(temp, file); } catch (error) { unlinkSync(temp); throw error; }
}

interface SkillAccess {
  list(): Skill[];
  isBuiltin(skill: Skill): boolean;
  save(input: Record<string, unknown>, old?: Skill, reviewed?: string): Skill;
}

/** Only reviewed files enter automation_skills. An edited file never silently changes a queued action. */
export function installSkillFiles(context: FeatureContext, access: SkillAccess) {
  const { db, root } = context.store;
  db.exec(`CREATE TABLE IF NOT EXISTS personal_skill_folder (id INTEGER PRIMARY KEY CHECK(id=1), directory TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS personal_skill_files (directory TEXT NOT NULL, name TEXT NOT NULL, skill_id TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(directory,name))`);
  const defaultDirectory = path.join(realpathSync(root), 'skills');
  const current = () => String(db.prepare('SELECT directory FROM personal_skill_folder WHERE id=1').get()?.directory ?? defaultDirectory);
  const tracked = db.prepare('SELECT skill_id,digest FROM personal_skill_files WHERE directory=? AND name=?');
  const track = db.prepare('INSERT OR REPLACE INTO personal_skill_files VALUES(?,?,?,?)');
  const forget = db.prepare('DELETE FROM personal_skill_files WHERE directory=? AND name=?');
  const personal = (skill: Skill) => !skill.owner && !access.isBuiltin(skill);
  // Keep the previous bytes until SQLite commits, including multi-skill template installs.
  const changes = new Map<string, string | undefined>();
  function transaction<T>(operation: () => T): T {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = operation();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      for (const [file, previous] of changes) {
        if (previous === undefined) unlinkSync(file);
        else write(file, previous);
      }
      throw error;
    } finally { changes.clear(); }
  }
  function replace(target: { file: string; contents?: string | undefined }, contents?: string) {
    if (target.contents === contents) return;
    if (contents === undefined) unlinkSync(target.file);
    else write(target.file, contents);
    if (!changes.has(target.file)) changes.set(target.file, target.contents);
  }
  function checkTarget(dir: string, skill: Skill, approved?: string) {
    const file = location(dir, skill.name);
    const contents = read(file);
    const row = tracked.get(dir, skill.name);
    if (contents !== undefined && digest(contents) !== approved && (!row || row.skill_id !== skill.id || row.digest !== digest(contents))) {
      throw new FeatureError(409, `/${skill.name} 파일이 변경됐거나 같은 이름의 파일이 있습니다. 개인 스킬 폴더에서 먼저 검토하세요.`);
    }
    return { file, contents };
  }
  function sync(skill: Skill, old?: Skill, approved?: string) {
    if (!personal(skill)) {
      if (old && personal(old)) remove(old);
      return;
    }
    const dir = directory(current(), true);
    const previous = old && old.name !== skill.name ? checkTarget(dir, old) : undefined;
    const target = checkTarget(dir, skill, approved);
    const contents = encode(skill);
    replace(target, contents);
    track.run(dir, skill.name, skill.id, digest(contents));
    if (previous && old) {
      replace(previous);
      forget.run(dir, old.name);
    }
  }
  function remove(skill: Skill) {
    if (!personal(skill)) return;
    const dir = directory(current(), true);
    replace(checkTarget(dir, skill));
    forget.run(dir, skill.name);
  }
  function unavailable(skill: Skill) {
    if (!personal(skill)) return;
    const dir = current();
    const row = tracked.get(dir, skill.name);
    if (!row || row.skill_id !== skill.id) return;
    try {
      const contents = read(location(directory(dir), skill.name));
      if (contents !== undefined && digest(contents) === row.digest) return;
    } catch { /* A missing or unsafe file cannot authorize the old instructions. */ }
    return '파일이 변경되었거나 사라졌습니다. 개인 스킬 폴더에서 다시 읽고 확인하세요.';
  }
  const { app } = context;
  app.get('/api/skill-files', route((_req, res) => res.json({ directory: current() })));
  app.put('/api/skill-files', route((req, res) => {
    const dir = directory(req.body?.directory, true);
    db.prepare('INSERT OR REPLACE INTO personal_skill_folder VALUES(1,?)').run(dir);
    context.changed('skills');
    res.json({ directory: dir });
  }));
  app.post('/api/skill-files/export', route((_req, res) => {
    const skills = access.list().filter(personal);
    transaction(() => { for (const skill of skills) sync(skill); });
    context.changed('skills');
    res.json({ exported: skills.length });
  }));
  app.post('/api/skill-files/scan', route((req, res) => {
    const dir = req.body?.directory === undefined ? directory(current(), true) : directory(req.body.directory);
    const existing = new Map(access.list().map(skill => [skill.name, skill]));
    const items = [], errors: string[] = [];
    let bytes = 0;
    for (const name of readdirSync(dir).sort()) {
      if (!command.safeParse(name).success) continue;
      try {
        const contents = read(location(dir, name));
        if (contents === undefined) continue;
        bytes += Buffer.byteLength(contents);
        if (bytes > 8 * limit || items.length >= 200) { errors.push('한 번에 최대 200개, 총 8 MiB까지 검토할 수 있습니다.'); break; }
        const data = decode(name, contents);
        const old = existing.get(name);
        const conflict = old && !personal(old) ? '내장 또는 플러그인 스킬과 이름이 같습니다.' : undefined;
        items.push({ ...data, conflict, updatedAt: old?.updatedAt });
      } catch (error) { errors.push(`${name}: ${error instanceof FeatureError ? error.message : '파일을 읽을 수 없습니다.'}`); }
    }
    res.json({ directory: dir, items, errors });
  }));
  app.post('/api/skill-files/import', route((req, res) => {
    const input = req.body;
    if (input?.confirmed !== true) throw new FeatureError(400, '파일을 검토하고 가져오기를 확인하세요.');
    const dir = directory(input.directory);
    const file = location(dir, input.name);
    const contents = read(file);
    if (!contents || digest(contents) !== input.digest) throw new FeatureError(409, '검토한 파일이 변경됐습니다. 다시 읽어 주세요.');
    const { digest: reviewed, ...fields } = decode(input.name, contents);
    const old = access.list().find(skill => skill.name === fields.name);
    if (old && !personal(old)) throw new FeatureError(403, '내장 또는 플러그인 스킬을 덮어쓸 수 없습니다.');
    if (old?.updatedAt !== input.updatedAt) throw new FeatureError(409, '기존 스킬이 변경됐습니다. 다시 검토하세요.');
    const scope = scopes.safeParse(input.sessionIds);
    if (!scope.success) throw new FeatureError(400, '적용할 봇을 지정하세요.');
    const skill = access.save({ ...fields, sessionIds: scope.data }, old, dir === directory(current(), true) ? reviewed : undefined);
    res.json({ skill });
  }));
  return { sync, remove, unavailable, transaction };
}
