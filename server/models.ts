import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { ModelCatalog, ModelOption, Provider } from '../shared/types.js';
import { isModelInput } from '../shared/models.js';

export async function modelCatalog(provider: Provider): Promise<ModelCatalog> {
  if (provider === 'claude') {
    return {
      provider,
      models: [
        { id: 'sonnet', name: 'Sonnet', description: '일상적인 코딩 · SDK가 해당 별칭의 버전을 결정합니다.' },
        { id: 'opus', name: 'Opus', description: '복잡한 추론 · SDK가 해당 별칭의 버전을 결정합니다.' },
        { id: 'haiku', name: 'Haiku', description: '빠르고 가벼운 작업 · SDK가 해당 별칭의 버전을 결정합니다.' },
      ],
      source: 'Claude Code 공식 모델 별칭',
      sourceUrl: 'https://code.claude.com/docs/en/model-config#model-aliases',
      notice: '별칭은 고정 버전이 아닙니다. 목록은 계정의 사용 권한이나 잔여 한도를 보장하지 않습니다.',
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
      const option: ModelOption = {
        id: entry.slug,
        name: typeof entry.display_name === 'string' ? entry.display_name.slice(0, 150) : entry.slug,
        description: typeof entry.description === 'string' ? entry.description.slice(0, 400) : '',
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
