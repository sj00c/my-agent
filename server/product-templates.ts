import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { z } from 'zod';
import { connectorCatalog } from '../shared/connectors.js';
import {
  avatarColors, avatarShapes, templateCategories, templateLimits,
  type BotProfile, type BotTemplateRecipe, type MemoryFact, type StagedTemplateImport, type TemplateDraft, type TemplateInstall,
  type TemplatePreview, type TemplateRevisionInfo, type TemplateSkill, type TemplateRoutine, type TemplateSummary,
} from '../shared/product.js';
import type { RoutineSchedule } from '../shared/automation.js';
import { automationTemplateApi } from './automation.js';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService } from './feature-context.js';
import { referenceName, type ReferenceLibraryService } from './reference-library.js';
import dailyPlanner from '../templates/daily-planner.json' with { type: 'json' };
import researchAnalyst from '../templates/research-analyst.json' with { type: 'json' };
import githubReviewer from '../templates/github-reviewer.json' with { type: 'json' };
import writingEditor from '../templates/writing-editor.json' with { type: 'json' };
import meetingNotes from '../templates/meeting-notes.json' with { type: 'json' };
import studyTutor from '../templates/study-tutor.json' with { type: 'json' };

const bundledSources: Record<string, unknown> = {
  'daily-planner': dailyPlanner, 'research-analyst': researchAnalyst, 'github-reviewer': githubReviewer,
  'writing-editor': writingEditor, 'meeting-notes': meetingNotes, 'study-tutor': studyTutor,
};

export type ParsedRecipe = Omit<BotTemplateRecipe, 'references'> & { references: { name: string; bytes: Buffer }[] };

const memorySchema = z.object({ kind: z.enum(['fact', 'instruction']), tier: z.enum(['profile', 'log']).optional(), text: z.string().trim().min(1).max(4000) });
const profileSchema = z.object({
  label: z.string().max(120), avatar: z.string().max(360000), color: z.string().regex(/^#[a-f0-9]{6}$/i),
  avatarShape: z.enum(['', ...avatarShapes]).default(''), avatarColor: z.enum(['', ...avatarColors]).default(''),
});
const baseSchema = {
  format: z.literal('my-bot-template'), title: z.string().trim().min(1).max(120),
  provider: z.enum(['claude', 'codex']), model: z.string().trim().min(1).max(200).optional(), profile: profileSchema,
};
const v1Schema = z.object({ ...baseSchema, version: z.literal(1), memories: z.array(memorySchema).max(100) });
const v2Schema = z.object({
  ...baseSchema, version: z.literal(2),
  description: z.string().trim().max(templateLimits.description).default(''),
  category: z.enum(templateCategories).default('other'),
  memories: z.array(memorySchema).max(templateLimits.memories).default([]),
  skills: z.array(z.object({
    name: z.string().max(64), instructions: z.string().max(24000), requirements: z.string().max(8000).optional(),
    approvalBoundaries: z.string().max(8000).optional(),
    steps: z.array(z.object({ action: z.string().max(100), detail: z.string().max(4000) })).max(500).optional(),
  })).max(templateLimits.skills).default([]),
  routines: z.array(z.object({
    name: z.string().max(120), prompt: z.string().max(24000),
    schedule: z.looseObject({ kind: z.string().max(40), timezone: z.string().max(100) }),
    eventFilter: z.looseObject({}).optional(),
  })).max(templateLimits.routines).default([]),
  connectors: z.array(z.object({ id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/), reason: z.string().trim().max(500).optional() })).max(templateLimits.connectors).default([]),
  gettingStarted: z.object({ prompt: z.string().trim().min(1).max(templateLimits.gettingStarted) }).optional(),
  references: z.array(z.object({ name: z.string(), data: z.string() })).max(templateLimits.references).default([]),
});

const secretPattern = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{20,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abpr]-[A-Za-z0-9-]{10,})|\b(?:password|api[_ -]?key|access[_ -]?token|client[_ -]?secret)\s*[:=]\s*\S+/i;
const normalize = (value: string) => value.toLocaleLowerCase().replace(/\s+/g, ' ');

/** Structural validation of an untrusted recipe (v1 or v2). Skills/routines are validated semantically by the automation service. */
export function parseRecipe(raw: unknown, avatarValue: (value: unknown) => string): ParsedRecipe {
  const version = raw && typeof raw === 'object' && 'version' in raw ? raw.version : undefined;
  const result = version === 1 ? v1Schema.safeParse(raw) : v2Schema.safeParse(raw);
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new FeatureError(400, `Invalid template${issue ? ` at ${issue.path.join('.') || 'root'}: ${issue.message}` : '.'}`);
  }
  const input = result.data;
  avatarValue(input.profile.avatar);
  if (input.version === 1) return { ...input, version: 2, description: '', category: 'other', memories: input.memories, skills: [], routines: [], connectors: [], references: [] };
  const skillNames = new Set<string>();
  for (const skill of input.skills) { if (skillNames.has(skill.name)) throw new FeatureError(400, `Duplicate skill name in template: ${skill.name}`); skillNames.add(skill.name); }
  const connectorIds = new Set<string>();
  for (const connector of input.connectors) { if (connectorIds.has(connector.id)) throw new FeatureError(400, `Duplicate connector requirement: ${connector.id}`); connectorIds.add(connector.id); }
  const references: ParsedRecipe['references'] = []; let total = 0;
  for (const file of input.references) {
    const name = referenceName(file.name);
    if (references.some(item => item.name === name)) throw new FeatureError(400, `Duplicate reference file: ${name}`);
    if (!/^[A-Za-z0-9+/]*={0,2}$/.test(file.data) || file.data.length % 4 !== 0) throw new FeatureError(400, `Reference ${name} is not valid base64.`);
    const bytes = Buffer.from(file.data, 'base64');
    if (!bytes.length || bytes.length > 25 * 1024 * 1024) throw new FeatureError(413, `Reference ${name} must be 1 byte to 25 MiB.`);
    total += bytes.length;
    if (total > templateLimits.referenceBytes) throw new FeatureError(413, 'Template reference files are limited to 48 MiB in total.');
    references.push({ name, bytes });
  }
  return { ...input, skills: input.skills as TemplateSkill[], routines: input.routines as unknown as TemplateRoutine[], references };
}

export function scheduleSummary(schedule: RoutineSchedule | Record<string, unknown>): string {
  const value = schedule as Record<string, unknown>;
  const zone = typeof value.timezone === 'string' ? ` (${value.timezone})` : '';
  switch (value.kind) {
    case 'cron': return `cron ${String(value.expression)}${zone}`;
    case 'interval': return `every ${String(value.minutes)} min${zone}`;
    case 'once': return `once at ${String(value.at)}${zone}`;
    case 'webhook': return 'incoming webhook';
    case 'provider': return `provider event ${String(value.source ?? '')} ${String(value.event ?? '')}`.trim();
    default: return String(value.kind);
  }
}

interface Dependencies {
  avatarValue(value: unknown): string;
  updateProfile(id: string, input: Record<string, unknown>): unknown;
  remember(id: string, input: Record<string, unknown>, source: string): unknown;
  profile(id: string): BotProfile;
  references: ReferenceLibraryService;
}

export function installTemplates(context: FeatureContext, deps: Dependencies): FeatureService {
  const { app, store } = context;
  const db = store.db;
  db.exec(`
    CREATE TABLE IF NOT EXISTS product_templates(id TEXT PRIMARY KEY, origin TEXT NOT NULL, source_session_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS product_template_revisions(template_id TEXT NOT NULL REFERENCES product_templates(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL, recipe TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL, PRIMARY KEY(template_id,revision));
    CREATE TABLE IF NOT EXISTS product_template_files(template_id TEXT NOT NULL, revision INTEGER NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, data BLOB NOT NULL,
      PRIMARY KEY(template_id,revision,name), FOREIGN KEY(template_id,revision) REFERENCES product_template_revisions(template_id,revision) ON DELETE CASCADE);
    CREATE TRIGGER IF NOT EXISTS product_template_revisions_immutable BEFORE UPDATE ON product_template_revisions BEGIN SELECT RAISE(ABORT,'Template revisions are immutable.'); END;
    CREATE TRIGGER IF NOT EXISTS product_template_files_immutable BEFORE UPDATE ON product_template_files BEGIN SELECT RAISE(ABORT,'Template revisions are immutable.'); END;
    CREATE TABLE IF NOT EXISTS product_template_installs(session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
      template_id TEXT, revision INTEGER, title TEXT NOT NULL, turn_id TEXT, state TEXT NOT NULL, created_at TEXT NOT NULL);
  `);
  const changed = () => context.changed('product-templates');
  const bundled = new Map<string, ParsedRecipe>();
  for (const [slug, raw] of Object.entries(bundledSources)) bundled.set(`bundled-${slug}`, parseRecipe(raw, deps.avatarValue));
  const staged = new Map<string, { recipe: ParsedRecipe; sourceName: string; receivedAt: number }>();
  const pruneStaged = () => { for (const [id, item] of staged) if (Date.now() - item.receivedAt > 60 * 60 * 1000) staged.delete(id); };

  const automation = (recipe: { skills: unknown[]; routines: unknown[] }) => {
    const api = automationTemplateApi(context);
    if (!api && (recipe.skills.length || recipe.routines.length)) throw new FeatureError(503, 'Skill and routine service is not available.');
    return api;
  };

  function preview(recipe: ParsedRecipe, templateId: string | null, revision: number | null) {
    const api = automation(recipe);
    const warnings: string[] = [];
    const claimed = new Set<string>(); const renames = new Map<string, string>();
    const skills = recipe.skills.map(raw => {
      const skill = api!.validateSkill(raw);
      let installName = api!.resolveSkillName(skill.name);
      for (let index = 2; claimed.has(installName); index++) installName = api!.resolveSkillName(`${skill.name.slice(0, 58)}-${index}`);
      claimed.add(installName);
      if (installName !== skill.name) { renames.set(skill.name, installName); warnings.push(`Skill /${skill.name} already exists; it will be installed as /${installName}.`); }
      return { ...skill, name: installName, original: skill.name };
    });
    const routines = recipe.routines.map(raw => {
      const routine = api!.validateRoutine(raw);
      const command = /^\/([a-z][a-z0-9-]*)/.exec(routine.prompt.trim());
      const prompt = command && renames.has(command[1]!) ? routine.prompt.trim().replace(`/${command[1]}`, `/${renames.get(command[1]!)}`) : routine.prompt;
      const schedule = routine.schedule as Record<string, unknown>;
      const needsSetup = schedule.kind === 'provider' ? 'Choose a connected account and enable it in Routines.'
        : schedule.kind === 'webhook' ? 'Create a webhook token and relay, then enable it in Routines.'
          : schedule.kind === 'once' && Date.parse(String(schedule.at)) <= Date.now() ? 'The one-time date has passed; edit the date before enabling.' : null;
      return { routine: { ...routine, prompt }, view: { name: routine.name, prompt, schedule: scheduleSummary(routine.schedule), needsSetup } };
    });
    const memories: TemplatePreview['memories'] = []; const seen = new Set<string>();
    for (const memory of recipe.memories) {
      const key = `${memory.kind}:${memory.tier ?? 'profile'}:${normalize(memory.text)}`;
      if (!seen.has(key)) { seen.add(key); memories.push({ kind: memory.kind, tier: memory.tier ?? 'profile', text: memory.text }); }
    }
    const globalEntries = Number(db.prepare('SELECT COUNT(*) AS count FROM product_memories WHERE session_id IS NULL').get()!.count);
    const fits = globalEntries + memories.length <= templateLimits.memories;
    if (!fits) warnings.push(`This template has ${memories.length} memories but ${globalEntries} global memories already exist; the visible limit is ${templateLimits.memories}. Remove memories before creating.`);
    const scanned: [string, string][] = [
      ...memories.map((memory, index) => [`memory ${index + 1}`, memory.text] as [string, string]),
      ...skills.map(skill => [`skill /${skill.name}`, `${skill.instructions}\n${skill.requirements ?? ''}`] as [string, string]),
      ...routines.map(item => [`routine ${item.view.name}`, item.view.prompt] as [string, string]),
      ...(recipe.gettingStarted ? [['getting-started prompt', recipe.gettingStarted.prompt] as [string, string]] : []),
    ];
    for (const [label, value] of scanned) if (secretPattern.test(value)) warnings.push(`${label} looks like it contains a secret. Review it before creating or sharing.`);
    const view: TemplatePreview = {
      templateId, revision, title: recipe.title, description: recipe.description, category: recipe.category,
      provider: recipe.provider, ...(recipe.model ? { model: recipe.model } : {}), profile: recipe.profile,
      memories, memoryCapacity: { globalEntries, limit: templateLimits.memories, fits },
      skills: skills.map(skill => ({ name: skill.original, installName: skill.name, instructions: skill.instructions, requirements: skill.requirements ?? '', approvalBoundaries: skill.approvalBoundaries ?? '', steps: skill.steps?.length ?? 0 })),
      routines: routines.map(item => item.view),
      connectors: recipe.connectors.map(connector => ({ id: connector.id, name: connectorCatalog.find(entry => entry.id === connector.id)?.name ?? null, ...(connector.reason ? { reason: connector.reason } : {}) })),
      references: recipe.references.map(file => ({ name: file.name, size: file.bytes.length })),
      ...(recipe.gettingStarted ? { gettingStarted: recipe.gettingStarted } : {}),
      warnings,
    };
    for (const connector of view.connectors) if (!connector.name) warnings.push(`Connector ${connector.id} is not in this app's catalog; add it manually in Connectors.`);
    return { view, install: { skills: skills.map(({ original: _original, ...skill }) => skill), routines: routines.map(item => item.routine) } };
  }

  const installRow = (row: Record<string, unknown>): TemplateInstall => ({ sessionId: String(row.session_id), templateId: row.template_id as string | null, revision: row.revision == null ? null : Number(row.revision), title: String(row.title), createdAt: String(row.created_at), turnId: row.turn_id as string | null, state: row.state as TemplateInstall['state'] });

  async function instantiate(recipe: ParsedRecipe, templateId: string | null, revision: number | null, options: { title?: unknown; startGettingStarted?: unknown; expected?: unknown }) {
    const { view, install } = preview(recipe, templateId, revision);
    if (!view.memoryCapacity.fits) throw new FeatureError(409, view.warnings.find(item => item.includes('visible limit')) ?? 'Memory limit exceeded.');
    // The user confirmed a specific preview; refuse silently different installation (e.g. renamed skills since preview).
    if (options.expected !== undefined) {
      const skills = options.expected && typeof options.expected === 'object' && 'skills' in options.expected ? options.expected.skills : undefined;
      if (!Array.isArray(skills) || skills.length !== view.skills.length || view.skills.some((skill, index) => skills[index] !== skill.installName)) throw new FeatureError(409, 'Installation changed since the preview. Review the preview again.');
    }
    if (options.title !== undefined && (typeof options.title !== 'string' || !options.title.trim() || options.title.length > 120)) throw new FeatureError(400, 'Title must contain 1–120 characters.');
    if (options.startGettingStarted !== undefined && typeof options.startGettingStarted !== 'boolean') throw new FeatureError(400, 'Invalid getting-started option.');
    const title = typeof options.title === 'string' ? options.title.trim() : recipe.title;
    const api = automation(recipe);
    const bot = store.create(recipe.provider, recipe.model, title).session;
    try {
      deps.updateProfile(bot.id, { label: recipe.profile.label, avatar: recipe.profile.avatar, color: recipe.profile.color, avatarShape: recipe.profile.avatarShape ?? '', avatarColor: recipe.profile.avatarColor ?? '' });
      const source = templateId ? `template:${templateId}@${revision}` : 'template:file';
      db.exec('BEGIN IMMEDIATE');
      try { for (const memory of view.memories) deps.remember(bot.id, { ...memory, scope: 'bot' }, source); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; }
      for (const file of recipe.references) await deps.references.add(bot.id, file.name, file.bytes);
      // Atomic and last: skills are bot-local, routines are always created paused.
      if (api && (install.skills.length || install.routines.length)) api.installForBot(bot.id, install, `template:${bot.id}`);
      db.prepare('INSERT INTO product_template_installs(session_id,template_id,revision,title,state,created_at) VALUES (?,?,?,?,?,?)').run(bot.id, templateId, revision, recipe.title, 'installed', new Date().toISOString());
    } catch (error) {
      try { store.deleteIdle(bot.id); } finally { await rm(path.join(store.root, 'sessions', bot.id), { recursive: true, force: true }); }
      context.changed('product');
      throw error;
    }
    let gettingStarted: { turnId: string; queued: boolean } | undefined; let warning: string | undefined;
    if (options.startGettingStarted === true && recipe.gettingStarted) {
      try {
        gettingStarted = await context.submit(bot.id, recipe.gettingStarted.prompt, { source: 'user' });
        db.prepare("UPDATE product_template_installs SET turn_id=?,state=CASE WHEN state='installed' THEN ? ELSE state END WHERE session_id=?").run(gettingStarted.turnId, gettingStarted.queued ? 'setup-queued' : 'setup-running', bot.id);
      } catch (error) { warning = `Bot created, but the getting-started prompt was not sent: ${error instanceof Error ? error.message : String(error)}`; }
    }
    context.changed('product', bot.id); changed();
    const record = db.prepare('SELECT * FROM product_template_installs WHERE session_id=?').get(bot.id)!;
    return { bot: { ...store.get(bot.id)!, profile: deps.profile(bot.id) }, install: installRow(record), preview: view, ...(gettingStarted ? { gettingStarted } : {}), ...(warning ? { warning } : {}) };
  }

  const unlisten = context.onEvent((sessionId, event) => {
    if (event.type !== 'status' && !(event.type === 'queue' && event.action === 'cancelled')) return;
    const row = db.prepare("SELECT state FROM product_template_installs WHERE session_id=? AND turn_id=? AND state IN ('setup-queued','setup-running')").get(sessionId, event.turnId);
    if (!row) return;
    const state = event.type === 'queue' ? 'setup-cancelled' : event.status === 'running' ? 'setup-running' : event.status === 'completed' ? 'setup-completed' : event.status === 'failed' ? 'setup-failed' : event.status === 'cancelled' ? 'setup-cancelled' : null;
    if (state && state !== row.state) { db.prepare('UPDATE product_template_installs SET state=? WHERE session_id=?').run(state, sessionId); context.changed('product', sessionId); }
  });
  for (const row of db.prepare("SELECT session_id,turn_id FROM product_template_installs WHERE state IN ('setup-queued','setup-running') AND turn_id IS NOT NULL").all()) {
    const latest = db.prepare("SELECT json_extract(payload,'$.status') AS status FROM events WHERE session_id=? AND turn_id=? AND json_extract(payload,'$.type')='status' ORDER BY id DESC LIMIT 1").get(row.session_id, row.turn_id);
    const status = latest?.status;
    if (status === 'completed' || status === 'failed' || status === 'cancelled') db.prepare('UPDATE product_template_installs SET state=? WHERE session_id=?').run(`setup-${status}`, row.session_id);
  }

  const revisionInfos = (id: string): TemplateRevisionInfo[] => db.prepare(`SELECT r.revision,r.created_at AS createdAt,r.note,
    (SELECT COUNT(*) FROM product_template_files f WHERE f.template_id=r.template_id AND f.revision=r.revision) AS referenceCount,
    (SELECT COALESCE(SUM(size),0) FROM product_template_files f WHERE f.template_id=r.template_id AND f.revision=r.revision) AS referenceBytes
    FROM product_template_revisions r WHERE r.template_id=? ORDER BY r.revision DESC`).all(id).map(row => ({ revision: Number(row.revision), createdAt: String(row.createdAt), note: String(row.note), referenceCount: Number(row.referenceCount), referenceBytes: Number(row.referenceBytes) }));
  const summary = (id: string, origin: TemplateSummary['origin'], recipe: Omit<ParsedRecipe, 'references'>, revisions: TemplateRevisionInfo[], meta: { sourceSessionId: string | null; createdAt: string; updatedAt: string }): TemplateSummary => ({
    id, origin, title: recipe.title, description: recipe.description, category: recipe.category, provider: recipe.provider,
    ...(recipe.model ? { model: recipe.model } : {}), profile: recipe.profile, currentRevision: revisions[0]?.revision ?? 1, revisions, ...meta,
    counts: { memories: recipe.memories.length, skills: recipe.skills.length, routines: recipe.routines.length, connectors: recipe.connectors.length, references: revisions[0]?.referenceCount ?? 0 },
  });
  const bundledSummary = (id: string, recipe: ParsedRecipe) => summary(id, 'bundled', recipe, [{ revision: 1, createdAt: '2026-01-01T00:00:00.000Z', note: 'Bundled with My-bot', referenceCount: recipe.references.length, referenceBytes: recipe.references.reduce((sum, file) => sum + file.bytes.length, 0) }], { sourceSessionId: null, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' });
  function templateSummary(id: string): TemplateSummary {
    const recipe = bundled.get(id);
    if (recipe) return bundledSummary(id, recipe);
    const row = db.prepare('SELECT * FROM product_templates WHERE id=?').get(id);
    if (!row) throw new FeatureError(404, 'Template not found.');
    const revisions = revisionInfos(id);
    const current = db.prepare('SELECT recipe FROM product_template_revisions WHERE template_id=? AND revision=?').get(id, revisions[0]!.revision)!;
    return summary(id, row.origin as TemplateSummary['origin'], JSON.parse(String(current.recipe)), revisions, { sourceSessionId: row.source_session_id as string | null, createdAt: String(row.created_at), updatedAt: String(row.updated_at) });
  }
  function loadRevision(id: string, revision: number, withFiles: boolean): ParsedRecipe {
    const recipe = bundled.get(id);
    if (recipe) { if (revision !== 1) throw new FeatureError(404, 'Revision not found.'); return recipe; }
    const row = db.prepare('SELECT recipe FROM product_template_revisions WHERE template_id=? AND revision=?').get(id, revision);
    if (!row) throw new FeatureError(404, 'Revision not found.');
    const files = db.prepare(`SELECT name,${withFiles ? 'data' : 'size'} FROM product_template_files WHERE template_id=? AND revision=? ORDER BY name`).all(id, revision);
    return { ...JSON.parse(String(row.recipe)), references: files.map(file => ({ name: String(file.name), bytes: withFiles ? Buffer.from(file.data as Uint8Array) : Buffer.alloc(Number(file.size)) })) };
  }
  function storeRevision(templateId: string | null, origin: 'saved' | 'imported', sourceSessionId: string | null, recipe: ParsedRecipe, note: string): TemplateSummary {
    const at = new Date().toISOString();
    const { references, ...stored } = recipe;
    const id = templateId ?? randomUUID();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (templateId) {
        if (bundled.has(templateId)) throw new FeatureError(409, 'Bundled templates are read-only. Save as a new template instead.');
        if (!db.prepare('SELECT id FROM product_templates WHERE id=?').get(templateId)) throw new FeatureError(404, 'Template not found.');
        db.prepare('UPDATE product_templates SET updated_at=?,source_session_id=COALESCE(?,source_session_id) WHERE id=?').run(at, sourceSessionId, templateId);
      } else {
        if (Number(db.prepare('SELECT COUNT(*) AS count FROM product_templates').get()!.count) >= templateLimits.templates) throw new FeatureError(409, `The gallery is limited to ${templateLimits.templates} saved templates.`);
        db.prepare('INSERT INTO product_templates(id,origin,source_session_id,created_at,updated_at) VALUES (?,?,?,?,?)').run(id, origin, sourceSessionId, at, at);
      }
      const revision = Number(db.prepare('SELECT COALESCE(MAX(revision),0)+1 AS next FROM product_template_revisions WHERE template_id=?').get(id)!.next);
      if (revision > templateLimits.revisions) throw new FeatureError(409, `A template keeps at most ${templateLimits.revisions} revisions. Save as a new template.`);
      db.prepare('INSERT INTO product_template_revisions(template_id,revision,recipe,note,created_at) VALUES (?,?,?,?,?)').run(id, revision, JSON.stringify(stored), note, at);
      for (const file of references) db.prepare('INSERT INTO product_template_files(template_id,revision,name,size,data) VALUES (?,?,?,?,?)').run(id, revision, file.name, file.bytes.length, file.bytes);
      db.exec('COMMIT');
    } catch (error) { db.exec('ROLLBACK'); throw error; }
    changed();
    return templateSummary(id);
  }
  const revisionParam = (value: unknown) => {
    const revision = Number(value);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new FeatureError(400, 'Invalid revision.');
    return revision;
  };
  const parseFile = (body: unknown): ParsedRecipe => {
    if (!Buffer.isBuffer(body)) throw new FeatureError(415, 'Upload the template file as application/octet-stream.');
    let raw: unknown;
    try { raw = JSON.parse(body.toString('utf8')); } catch { throw new FeatureError(400, 'Template file is not valid JSON.'); }
    const recipe = parseRecipe(raw, deps.avatarValue);
    preview(recipe, null, null);
    return recipe;
  };
  function draft(id: string): { recipe: Omit<ParsedRecipe, 'references'>; warnings: string[] } {
    requireSession(context, id);
    const bot = store.get(id)!; const profile = deps.profile(id);
    const memories = db.prepare("SELECT kind,tier,text FROM product_memories WHERE session_id=? ORDER BY CASE tier WHEN 'profile' THEN 0 ELSE 1 END,updated_at DESC LIMIT ?").all(id, templateLimits.memories)
      .map(row => ({ kind: row.kind as MemoryFact['kind'], tier: row.tier as MemoryFact['tier'], text: String(row.text) }));
    const exported = automationTemplateApi(context)?.exportForBot(id) ?? { skills: [], routines: [] };
    const warnings: string[] = [];
    if (exported.skills.length > templateLimits.skills || exported.routines.length > templateLimits.routines) warnings.push(`Only the first ${templateLimits.skills} skills and ${templateLimits.routines} routines are included.`);
    if (!automationTemplateApi(context)) warnings.push('Skill and routine service is unavailable; skills and routines are not included.');
    const install = db.prepare('SELECT template_id FROM product_template_installs WHERE session_id=?').get(id);
    const savedFrom = db.prepare('SELECT id FROM product_templates WHERE source_session_id=? ORDER BY updated_at DESC LIMIT 1').get(id);
    const baseId = typeof savedFrom?.id === 'string' ? savedFrom.id : typeof install?.template_id === 'string' && (bundled.has(install.template_id) || db.prepare('SELECT id FROM product_templates WHERE id=?').get(install.template_id)) ? install.template_id : null;
    const base = baseId ? loadRevision(baseId, templateSummary(baseId).currentRevision, false) : null;
    const recipe: Omit<ParsedRecipe, 'references'> = {
      format: 'my-bot-template', version: 2, title: bot.title, description: base?.description ?? '', category: base?.category ?? 'other',
      provider: bot.provider, ...(bot.model ? { model: bot.model } : {}),
      profile: { label: profile.label, avatar: profile.avatar, color: profile.color, avatarShape: profile.avatarShape, avatarColor: profile.avatarColor }, memories,
      skills: exported.skills.slice(0, templateLimits.skills), routines: exported.routines.slice(0, templateLimits.routines),
      connectors: base?.connectors ?? [],
      ...(base?.gettingStarted ? { gettingStarted: base.gettingStarted } : {}),
    };
    for (const [index, memory] of memories.entries()) if (secretPattern.test(memory.text)) warnings.push(`Memory ${index + 1} looks like it contains a secret.`);
    return { recipe, warnings };
  }

  // Gallery
  app.get('/api/product/templates', route((_req, res) => {
    const saved = db.prepare('SELECT id FROM product_templates ORDER BY updated_at DESC').all().map(row => templateSummary(String(row.id)));
    res.json({ templates: [...[...bundled.keys()].map(id => templateSummary(id)), ...saved], categories: templateCategories, limits: templateLimits });
  }));
  app.get('/api/product/templates/staged', route((_req, res) => {
    pruneStaged();
    const items: StagedTemplateImport[] = [];
    for (const [id, item] of staged) {
      try { items.push({ id, sourceName: item.sourceName, receivedAt: new Date(item.receivedAt).toISOString(), preview: preview(item.recipe, null, null).view }); } catch { staged.delete(id); }
    }
    res.json({ staged: items });
  }));
  const rawTemplate = express.raw({ type: 'application/octet-stream', limit: templateLimits.fileBytes });
  app.post('/api/product/templates/staged', rawTemplate, route((req, res) => {
    pruneStaged();
    const recipe = parseFile(req.body);
    if (staged.size >= 10) throw new FeatureError(429, 'Too many template imports are waiting for confirmation. Confirm or discard them first.');
    const header = req.get('x-template-name');
    let sourceName = 'template.json';
    try { if (header) sourceName = decodeURIComponent(header).replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) || sourceName; } catch { /* Keep the default label for a malformed header. */ }
    const id = randomUUID();
    staged.set(id, { recipe, sourceName, receivedAt: Date.now() });
    changed(); res.status(201).json({ stagedId: id, title: recipe.title });
  }));
  app.post('/api/product/templates/staged/:stagedId/accept', route((req, res) => {
    const item = staged.get(String(req.params.stagedId));
    if (!item) throw new FeatureError(404, 'Staged import not found or expired.');
    const template = storeRevision(null, 'imported', null, item.recipe, `Imported from ${item.sourceName}`);
    staged.delete(String(req.params.stagedId)); changed();
    res.status(201).json({ template });
  }));
  app.delete('/api/product/templates/staged/:stagedId', route((req, res) => { staged.delete(String(req.params.stagedId)); changed(); res.json({ ok: true }); }));
  app.post('/api/product/templates/import', rawTemplate, route((req, res) => {
    const recipe = parseFile(req.body);
    const name = typeof req.query.name === 'string' ? req.query.name.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 200) : 'file';
    res.status(201).json({ template: storeRevision(null, 'imported', null, recipe, `Imported from ${name}`) });
  }));
  app.post('/api/product/templates', route((req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''; requireSession(context, sessionId);
    const templateId = body.templateId === undefined || body.templateId === null ? null : String(body.templateId);
    if (body.note !== undefined && (typeof body.note !== 'string' || body.note.length > 200)) throw new FeatureError(400, 'Revision note must be at most 200 characters.');
    const note = typeof body.note === 'string' ? body.note.trim() : '';
    const names = body.references ?? [];
    if (!Array.isArray(names) || names.length > templateLimits.references) throw new FeatureError(400, 'Choose at most 200 reference files.');
    const { recipe: { gettingStarted, ...recipe } } = draft(sessionId);
    const overrides: Record<string, unknown> = gettingStarted ? { gettingStarted } : {};
    for (const key of ['title', 'description', 'category', 'connectors', 'gettingStarted'] as const) if (body[key] !== undefined) overrides[key] = body[key];
    if (body.gettingStarted === null) delete overrides.gettingStarted;
    let total = 0;
    const references = names.map(raw => {
      const name = referenceName(raw); const bytes = deps.references.read(sessionId, name);
      total += bytes.length;
      if (total > templateLimits.referenceBytes) throw new FeatureError(413, 'Reference files included in a template are limited to 48 MiB in total.');
      return { name, data: bytes.toString('base64') };
    });
    const parsed = parseRecipe({ ...recipe, ...overrides, references }, deps.avatarValue);
    preview(parsed, null, null);
    res.status(201).json({ template: storeRevision(templateId, 'saved', sessionId, parsed, note) });
  }));
  app.get('/api/product/templates/:id', route((req, res) => res.json({ template: templateSummary(String(req.params.id)) })));
  app.delete('/api/product/templates/:id', route((req, res) => {
    const id = String(req.params.id);
    if (bundled.has(id)) throw new FeatureError(409, 'Bundled templates cannot be deleted.');
    if (!Number(db.prepare('DELETE FROM product_templates WHERE id=?').run(id).changes)) throw new FeatureError(404, 'Template not found.');
    changed(); res.json({ ok: true });
  }));
  app.get('/api/product/templates/:id/revisions/:revision/preview', route((req, res) => {
    const id = String(req.params.id); const revision = revisionParam(req.params.revision);
    res.json({ preview: preview(loadRevision(id, revision, false), id, revision).view });
  }));
  app.post('/api/product/templates/:id/revisions/:revision/create', route(async (req, res) => {
    const id = String(req.params.id); const revision = revisionParam(req.params.revision);
    res.status(201).json(await instantiate(loadRevision(id, revision, true), id, revision, { title: req.body?.title, startGettingStarted: req.body?.startGettingStarted, expected: req.body?.expected }));
  }));
  app.get('/api/product/templates/:id/revisions/:revision/export', route((req, res) => {
    const id = String(req.params.id); const revision = revisionParam(req.params.revision);
    const withReferences = req.query.references === '1';
    const { references, ...recipe } = loadRevision(id, revision, withReferences);
    const file: BotTemplateRecipe = { ...recipe, references: withReferences ? references.map(item => ({ name: item.name, data: item.bytes.toString('base64') })) : [] };
    const slug = recipe.title.normalize('NFKD').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-|-$/g, '').toLowerCase().slice(0, 60) || 'my-bot';
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${slug}-r${revision}.mybot-template.json"`);
    res.send(JSON.stringify(file, null, 2));
  }));
  app.get('/api/product/bots/:id/template', route(async (req, res) => {
    const id = String(req.params.id); const { recipe, warnings } = draft(id);
    const result: TemplateDraft = { recipe, references: (await deps.references.list(id)).files, warnings };
    res.json(result);
  }));
  app.get('/api/product/bots/:id/template-install', route((req, res) => {
    const id = String(req.params.id); requireSession(context, id);
    const row = db.prepare('SELECT * FROM product_template_installs WHERE session_id=?').get(id);
    const saved = db.prepare('SELECT id FROM product_templates WHERE source_session_id=? ORDER BY updated_at DESC').all(id).map(item => String(item.id));
    res.json({ install: row ? installRow(row) : null, savedTemplates: saved });
  }));
  return { close() { unlisten(); staged.clear(); } };
}
