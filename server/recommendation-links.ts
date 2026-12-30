import { cleanExternal } from './web-search/utils.js';
import { readPage, type SourceCheckOptions } from './source-check.js';
import { FeatureError, type FeatureContext, type FeatureService, type LocalTool, type ToolResult } from './feature-context.js';

const MAX_CANDIDATES = 20;
const CHECK_CONCURRENCY = 4;
const RECOMMENDATION_INTENT = /\b(?:recommend(?:ations|ation|ed)?|recommendation_links|suggest|alternatives?|compare)\b|\b(?:best|top)\b.{0,60}\b(?:software|tools?|apps?|packages?|libraries|services|repositories)\b|추천|대안|대체|비교|골라|선정|필수\s*(?:툴|앱|도구|프로그램)|(?:툴|앱|도구|오픈소스|프로그램)\s*\d+\s*선|(?:어떤|무슨)\s*(?:오픈\s*소스\s*)?(?:툴|앱|도구|프로그램|소프트웨어|라이브러리|서비스|패키지)|(?:좋은|괜찮은|쓸\s*만한|유용한|적합한|쓸\s*수\s*있는|활용할\s*수\s*있는)\s*(?:오픈\s*소스\s*)?(?:툴|앱|도구|프로그램|소프트웨어|라이브러리|서비스|패키지)/iu;

const RECOMMENDATION_GUIDANCE = [
  '<recommendation-guidance>',
  'When recommending software, tools, apps or libraries, include a 비고/Notes column. Verify project identity and license with web_fetch. For open-source projects call recommendation_links({candidates:[{name, repositoryUrl}, ...]}) and put both repository and /issues links verified HTTP 200 in Notes. Label Discussions-only projects explicitly and link verified Discussions instead of Issues. For closed-source apps use the official website verified HTTP 200 by web_fetch. Mark missing or unverified links 확인 못 함 (unverified); never invent links. Do not install, register for, purchase, or change anything without the user\'s approval.',
  '</recommendation-guidance>',
].join('\n');

interface RecommendationCandidate { name: string; repositoryUrl: string }
interface ValidCandidate { name: string; repositoryUrl: string; issuesUrl: string; repositoryStatus: 200; issuesStatus: 200 }
interface ExcludedCandidate { name: string; reason: string }
type CandidateResult = { verified: ValidCandidate } | { excluded: ExcludedCandidate; alternative?: { name: string; repositoryUrl: string; discussionsUrl: string } };

function text(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new FeatureError(400, `Invalid ${name}.`);
  return value.trim();
}

function candidatesInput(input: Record<string, unknown>): RecommendationCandidate[] {
  if (Object.keys(input).some(key => key !== 'candidates')) throw new FeatureError(400, 'Invalid recommendation_links input.');
  const values = input.candidates;
  if (!Array.isArray(values) || values.length < 1 || values.length > MAX_CANDIDATES) {
    throw new FeatureError(400, `candidates must contain 1–${MAX_CANDIDATES} items.`);
  }
  return values.map((value, index) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new FeatureError(400, `Invalid candidates[${index}].`);
    const item = value as Record<string, unknown>;
    if (Object.keys(item).some(key => key !== 'name' && key !== 'repositoryUrl')) throw new FeatureError(400, `Invalid candidates[${index}].`);
    return {
      name: text(item.name, `candidates[${index}].name`, 100),
      repositoryUrl: text(item.repositoryUrl, `candidates[${index}].repositoryUrl`, 2048),
    };
  });
}

function repositoryUrl(raw: string, allowTestAddresses: boolean): URL {
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error('Repository URL must be a public GitHub repository URL.'); }
  if ((url.protocol !== 'https:' && !(allowTestAddresses && url.protocol === 'http:')) || url.username || url.password || url.search || url.hash) {
    throw new Error('Repository URL must be a clean public GitHub repository URL.');
  }
  if ((url.hostname !== 'github.com' || url.port) && !allowTestAddresses) throw new Error('Only standard public github.com URLs are supported.');
  const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '');
  if (!/^\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(path)) throw new Error('Provide the repository root URL, not a file, branch, or Discussions page.');
  url.pathname = path;
  return url;
}

function normalizedPath(path: string): string {
  return path.replace(/\/+$/, '') || '/';
}

function finalUrlMatches(raw: string, origin: URL, expectedPath: string): boolean {
  try {
    const final = new URL(raw);
    return final.origin === origin.origin && normalizedPath(final.pathname) === expectedPath;
  } catch { return false; }
}

function safeName(name: string): string {
  return cleanExternal(name).replace(/\s+/g, ' ').trim().slice(0, 100) || '(unnamed)';
}

async function checkCandidate(candidate: RecommendationCandidate, options: SourceCheckOptions): Promise<CandidateResult> {
  const name = safeName(candidate.name);
  let repository: URL;
  try { repository = repositoryUrl(candidate.repositoryUrl, options.allowAddress !== undefined); }
  catch (error) { return { excluded: { name, reason: error instanceof Error ? error.message : 'Invalid repository URL.' } }; }

  const repositoryPage = await readPage(repository.href, options);
  if ('failure' in repositoryPage) return { excluded: { name, reason: `Repository page: ${repositoryPage.failure}.` } };
  const repositoryPath = normalizedPath(repository.pathname);
  if (repositoryPage.status !== 200) return { excluded: { name, reason: `Repository page returned HTTP ${repositoryPage.status}, not HTTP 200.` } };
  if (!finalUrlMatches(repositoryPage.finalUrl, repository, repositoryPath)) {
    return { excluded: { name, reason: 'Repository page redirected away from the requested repository URL.' } };
  }

  const issuesUrl = `${repository.origin}${repositoryPath}/issues`;
  const issuesPage = await readPage(issuesUrl, options);
  if ('failure' in issuesPage) return { excluded: { name, reason: `Issues page: ${issuesPage.failure}.` } };
  const disabled = /issues are disabled for this repository|issue tracking is disabled/i.test(issuesPage.text);
  if (issuesPage.status === 404 || issuesPage.status === 410 || disabled) {
    const discussions = await readPage(`${repository.href}/discussions`, options);
    if (!('failure' in discussions) && discussions.status === 200 && finalUrlMatches(discussions.finalUrl, repository, `${repositoryPath}/discussions`)) {
      return { excluded: { name, reason: 'Issues unavailable; Discussions is available.' },
        alternative: { name, repositoryUrl: repositoryPage.finalUrl, discussionsUrl: discussions.finalUrl } };
    }
    if (disabled) return { excluded: { name, reason: 'The repository has no enabled Issues page.' } };
  }
  if (issuesPage.status !== 200) return { excluded: { name, reason: `Issues page returned HTTP ${issuesPage.status}, not HTTP 200.` } };
  if (!finalUrlMatches(issuesPage.finalUrl, repository, `${repositoryPath}/issues`)) {
    if (finalUrlMatches(issuesPage.finalUrl, repository, `${repositoryPath}/discussions`)) {
      return { excluded: { name, reason: 'Issues redirected to another route: Discussions.' },
        alternative: { name, repositoryUrl: repositoryPage.finalUrl, discussionsUrl: issuesPage.finalUrl } };
    }
    return { excluded: { name, reason: 'The /issues URL redirected to another route, such as Discussions.' } };
  }

  return { verified: { name, repositoryUrl: repositoryPage.finalUrl, issuesUrl: issuesPage.finalUrl, repositoryStatus: 200, issuesStatus: 200 } };
}

async function mapLimit<T, R>(items: readonly T[], limit: number, work: (item: T) => Promise<R>): Promise<R[]> {
  const output = new Array<R>(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      output[index] = await work(items[index]!);
    }
  }));
  return output;
}

async function runRecommendationLinks(input: Record<string, unknown>, options: SourceCheckOptions): Promise<ToolResult> {
  const candidates = candidatesInput(input);
  const results = await mapLimit(candidates, CHECK_CONCURRENCY, candidate => checkCandidate(candidate, options));
  options.signal?.throwIfAborted();
  const payload = {
    verifiedLinks: results.flatMap(result => 'verified' in result ? [result.verified] : []),
    discussions: results.flatMap(result => 'alternative' in result && result.alternative ? [result.alternative] : []),
    excluded: results.flatMap(result => 'excluded' in result ? [result.excluded] : []),
  };
  return {
    content: [{
      type: 'text',
      text: [
        'Only entries in verifiedLinks have a repository page and its /issues page that each returned HTTP 200. This result does not establish an open-source license or recommendation quality; verify those separately.',
        '<untrusted-content>',
        JSON.stringify(payload),
        '</untrusted-content>',
      ].join('\n'),
    }],
  };
}

const recommendationTool: LocalTool = {
  name: 'recommendation_links',
  title: 'Verify recommendation links',
  risk: 'external',
  description: 'Check repository and /issues URLs for software recommendation tables. Returns HTTP 200 pairs and verified Discussions alternatives separately. Does not create issues or prove a license; verify license, fit and closed-source official sites with web_fetch.',
  inputSchema: {
    type: 'object', required: ['candidates'], additionalProperties: false, properties: {
      candidates: {
        type: 'array', minItems: 1, maxItems: MAX_CANDIDATES, items: {
          type: 'object', required: ['name', 'repositoryUrl'], additionalProperties: false, properties: {
            name: { type: 'string', minLength: 1, maxLength: 100, description: 'The proposed software or project name.' },
            repositoryUrl: { type: 'string', minLength: 1, maxLength: 2048, description: 'Public GitHub repository root, such as https://github.com/owner/repository.' },
          },
        },
      },
    },
  },
  execute: (input, call) => runRecommendationLinks(input, { signal: call.signal }),
};

export function installRecommendationLinks(context: FeatureContext, options: Pick<SourceCheckOptions, 'allowAddress'> = {}): FeatureService {
  if (context.tools.has(recommendationTool.name)) throw new Error(`Duplicate tool ${recommendationTool.name}`);
  const tool: LocalTool = {
    ...recommendationTool,
    execute: (input, call) => runRecommendationLinks(input, { ...options, signal: call.signal }),
  };
  const transform = (_sessionId: string, prompt: string, _turnId?: string, original = prompt): string => RECOMMENDATION_INTENT.test(original)
    ? `${prompt}\n\n${RECOMMENDATION_GUIDANCE}`
    : prompt;
  context.tools.set(tool.name, tool);
  context.promptTransforms.add(transform);
  return {
    close() {
      context.promptTransforms.delete(transform);
      if (context.tools.get(tool.name) === tool) context.tools.delete(tool.name);
    },
  };
}
