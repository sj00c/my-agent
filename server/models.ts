import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ModelCatalog, ModelOption, Provider } from '../shared/types.js';
import type { DatabaseSync } from 'node:sqlite';
import { isEffort, isModelInput } from '../shared/models.js';

/** Saves the Claude models the SDK listed during a run (`supportedModels()`): the picker's list from then on. */
export function saveClaudeModels(db: DatabaseSync, models: ModelOption[]): void {
  if (!models.length) return;
  db.prepare('INSERT INTO model_catalogs(provider, models, fetched_at) VALUES (?, ?, ?) ON CONFLICT(provider) DO UPDATE SET models = excluded.models, fetched_at = excluded.fetched_at')
    .run('claude', JSON.stringify(models), new Date().toISOString());
}

export async function modelCatalog(provider: Provider, db: DatabaseSync): Promise<ModelCatalog> {
  if (provider === 'claude') {
    const saved = db.prepare("SELECT models, fetched_at FROM model_catalogs WHERE provider = 'claude'").get() as { models: string; fetched_at: string } | undefined;
    if (saved) {
      return {
        provider, models: JSON.parse(saved.models) as ModelOption[], fetchedAt: saved.fetched_at,
        source: '이 계정의 Claude Agent SDK 모델 목록 (마지막 실행 때 받음)',
        notice: '정확한 버전 ID를 고르면 그 버전에 고정됩니다. 목록은 Claude 봇이 한 번 실행될 때마다 새로 받습니다.',
      };
    }
    return {
      provider,
      models: [
        { id: 'sonnet', name: 'Sonnet', description: '일상적인 작업 · SDK가 해당 별칭의 버전을 결정합니다.' },
        { id: 'opus', name: 'Opus', description: '복잡한 추론 · SDK가 해당 별칭의 버전을 결정합니다.' },
        { id: 'haiku', name: 'Haiku', description: '빠르고 가벼운 작업 · SDK가 해당 별칭의 버전을 결정합니다.' },
      ],
      source: 'Claude Code 공식 모델 별칭',
      sourceUrl: 'https://code.claude.com/docs/en/model-config#model-aliases',
      notice: 'Claude 봇이 한 번 실행되면 이 계정에서 쓸 수 있는 정확한 버전 목록과 사고 수준으로 바뀝니다.',
    };
  }

  // Read only the public model cache, never auth.json, account identity, or config.
  const cachePath = path.join(process.env.CODEX_HOME || path.join(homedir(), '.codex'), 'models_cache.json');
  const catalog: ModelCatalog = {
    provider, models: [], source: '로컬 Codex 공개 모델 캐시 · models_cache.json',
    notice: '로컬 캐시는 현재 앱의 OAuth 계정과 다르거나 오래되었을 수 있습니다. 사용 권한을 보장하지 않습니다.',
  };
  try {
    const cache: unknown = JSON.parse(await readFile(cachePath, 'utf8'));
    if (!cache || typeof cache !== 'object' || !('models' in cache) || !Array.isArray(cache.models)) throw new Error('Invalid model cache');
    const seen = new Set<string>();
    for (const entry of cache.models) {
      if (!entry || typeof entry !== 'object' || entry.visibility !== 'list' || !isModelInput(entry.slug) || !entry.slug.trim() || seen.has(entry.slug)) continue;
      seen.add(entry.slug);
      const efforts = (Array.isArray(entry.supported_reasoning_levels) ? entry.supported_reasoning_levels as unknown[] : [])
        .map(level => level && typeof level === 'object' ? (level as { effort?: unknown }).effort : undefined).filter(effort => isEffort('codex', effort));
      const option: ModelOption = {
        id: entry.slug,
        name: typeof entry.display_name === 'string' ? entry.display_name.slice(0, 150) : entry.slug,
        description: typeof entry.description === 'string' ? entry.description.slice(0, 400) : '',
        ...(efforts.length ? { efforts } : {}),
        ...(isEffort('codex', entry.default_reasoning_level) ? { defaultEffort: entry.default_reasoning_level } : {}),
      };
      catalog.models.push(option);
    }
    if ('fetched_at' in cache && typeof cache.fetched_at === 'string' && Number.isFinite(Date.parse(cache.fetched_at))) {
      catalog.fetchedAt = new Date(cache.fetched_at).toISOString();
    }
    if (!catalog.models.length) catalog.notice = '캐시에 표시 가능한 모델이 없습니다. SDK 자동 선택 또는 직접 입력을 사용하세요. 계정 권한은 실행 시 확인됩니다.';
  } catch {
    catalog.notice = '읽을 수 있는 로컬 모델 캐시가 없습니다. SDK 자동 선택 또는 직접 입력을 사용하세요. 모델 버전을 추측하지 않습니다.';
  }
  return catalog;
}
