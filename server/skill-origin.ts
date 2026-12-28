import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Skill } from '../shared/automation.js';
import type { BuiltinSkill } from './builtin-skills.js';
import { z } from 'zod';

/** The text of a bundled skill as stored (saveSkill trims) so an untouched copy can be told from an edited one. */
export const builtinHash = (skill: Pick<Skill, 'instructions' | 'requirements' | 'approvalBoundaries'>): string =>
  createHash('sha256').update(JSON.stringify([skill.instructions.trim(), skill.requirements.trim(), skill.approvalBoundaries.trim()])).digest('hex');

interface StoredSkillRow { data: string }
interface BuiltinTrackingRow { hash: string | null; skillId: string | null }

export const skillSchema: z.ZodType<Skill> = z.object({
  id: z.string(), name: z.string(), instructions: z.string(), requirements: z.string(), approvalBoundaries: z.string(),
  enabled: z.boolean(), sessionIds: z.array(z.string()).nullable(),
  steps: z.array(z.object({ action: z.string(), detail: z.string() })), createdAt: z.string(), updatedAt: z.string(),
  owner: z.string().nullable().default(null),
});

const readSkill = (row: StoredSkillRow): Skill => skillSchema.parse(JSON.parse(row.data));

function untouched(skill: Skill, builtin: BuiltinSkill): boolean {
  return skill.name === builtin.name && skill.owner === null && skill.steps.length === 0;
}

/**
 * Installs or updates only provably untouched bundled skills. The caller owns creation and migration of
 * automation_builtin_skills, including its nullable skill_id column.
 */
export function installBuiltinSkills(
  db: DatabaseSync,
  builtins: readonly BuiltinSkill[],
  earlier: Readonly<Record<string, readonly string[]>>,
  saveSkill: (input: Record<string, unknown>, old?: Skill) => Skill,
  migrateLegacy: boolean,
): (skill: Skill) => boolean {
  const readTracking = db.prepare('SELECT hash,skill_id AS skillId FROM automation_builtin_skills WHERE name=?');
  const readById = db.prepare('SELECT data FROM automation_skills WHERE id=?');
  const readByName = db.prepare('SELECT data FROM automation_skills WHERE name=?');
  const writeTracking = db.prepare(`INSERT INTO automation_builtin_skills(name,hash,skill_id) VALUES(?,?,?)
    ON CONFLICT(name) DO UPDATE SET hash=excluded.hash,skill_id=excluded.skill_id`);

  const track = (name: string, hash: string | null, skillId: string | null) => writeTracking.run(name, hash, skillId);
  const saveAndTrack = (builtin: BuiltinSkill, shipped: string, old?: Skill) => {
    const saved = saveSkill({ ...builtin }, old);
    track(builtin.name, shipped, saved.id);
    return saved;
  };

  for (const builtin of builtins) {
    const shipped = builtinHash(builtin);
    const tracked = readTracking.get(builtin.name) as BuiltinTrackingRow | undefined;

    // Once an installed ID is known, never adopt a same-name replacement or recreate a missing/deleted copy.
    if (tracked?.skillId) {
      const row = readById.get(tracked.skillId) as StoredSkillRow | undefined;
      if (!row) continue;
      const skill = readSkill(row);
      if (!untouched(skill, builtin)) continue;
      const current = builtinHash(skill);
      if (current === shipped) {
        if (tracked.hash !== shipped) track(builtin.name, shipped, skill.id);
      } else if (tracked.hash ? current === tracked.hash : earlier[builtin.name]?.includes(current)) {
        saveAndTrack(builtin, shipped, skill);
      }
      continue;
    }

    // Name-based attribution is a one-time migration only. A nullable legacy ID must not be guessed again on restart,
    // and an untracked same-name user skill must not become builtin after the migration window has closed.
    if (!migrateLegacy && tracked) continue;
    const row = readByName.get(builtin.name) as StoredSkillRow | undefined;
    if (!row) {
      if (!tracked) saveAndTrack(builtin, shipped);
      continue;
    }
    if (!migrateLegacy) {
      track(builtin.name, null, null);
      continue;
    }
    const skill = readSkill(row);
    if (!untouched(skill, builtin)) {
      if (!tracked) track(builtin.name, null, null);
      continue;
    }

    const current = builtinHash(skill);
    if (current === shipped) {
      track(builtin.name, shipped, skill.id);
    } else if (tracked?.hash ? current === tracked.hash : earlier[builtin.name]?.includes(current)) {
      saveAndTrack(builtin, shipped, skill);
    } else if (!tracked) {
      // Remember that this name was present but did not match an official shipped text; don't replace it later.
      track(builtin.name, null, null);
    }
  }

  const byName = new Map(builtins.map(builtin => [builtin.name, builtinHash(builtin)]));
  return (skill: Skill): boolean => {
    const shipped = byName.get(skill.name);
    if (!shipped || skill.owner !== null || skill.steps.length) return false;
    const tracked = readTracking.get(skill.name) as BuiltinTrackingRow | undefined;
    return tracked?.skillId === skill.id && builtinHash(skill) === shipped;
  };
}
