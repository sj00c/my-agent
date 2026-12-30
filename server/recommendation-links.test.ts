import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { FeatureContext, ToolResult } from './feature-context.js';
import { installRecommendationLinks } from './recommendation-links.js';

let server: Server;
let base = '';
const hits = new Map<string, number>();

before(async () => {
  server = createServer((req, res) => {
    const route = req.url ?? '/';
    hits.set(route, (hits.get(route) ?? 0) + 1);
    const page = (status: number, title: string, body: string) => {
      res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html><html><head><title>${title}</title></head><body><main><h1>${title}</h1><p>${body}</p></main></body></html>`);
    };
    if (route === '/acme/tool6/issues') return page(404, 'Not Found', 'This project issue page cannot be found.');
    if (route === '/acme/tool7') return page(403, 'Forbidden', 'Access denied.');
    if (route === '/acme/tool8/issues') {
      res.writeHead(302, { Location: '/acme/tool8/discussions' });
      return res.end();
    }
    if (route === '/acme/tool8/discussions') return page(200, 'Discussions', 'Community discussions for this repository.');
    if (route === '/acme/tool10') {
      res.writeHead(302, { Location: '/login?return_to=%2Facme%2Ftool10' });
      return res.end();
    }
    if (route === '/login' || route.startsWith('/login?')) return page(200, 'Sign in', 'Sign in to view this private repository.');
    if (route === '/acme/tool11') return page(404, 'Not Found', 'This private repository cannot be found.');
    if (route === '/acme/tool12/issues') return page(201, 'Created', 'Issue tracker page.');
    if (route === '/acme/tool13') return page(200, 'Page not found', 'This page does not exist.');
    if (route === '/acme/tool14/issues') return page(200, 'Issues disabled', 'Issues are disabled for this repository.');
    if (route === '/acme/tool14/discussions') return page(200, 'Discussions', 'Community discussions for this repository.');
    if (route === '/acme/tool9') {
      res.writeHead(301, { Location: '/acme/tool9/' });
      return res.end();
    }
    if (route === '/acme/tool9/' || route === '/acme/tool9/issues') return page(200, 'Repository page', 'A public project repository page with readable content.');
    if (/^\/acme\/tool(?:[1-8]|12|14)(?:\/issues)?$/.test(route)) return page(200, 'Repository page', 'A public project repository page with readable content.');
    return page(404, 'Not Found', 'This page cannot be found.');
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', listening.resolve);
  await listening.promise;
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
});

function fixture() {
  const context = { tools: new Map(), promptTransforms: new Set() } as unknown as FeatureContext;
  const service = installRecommendationLinks(context, { allowAddress: () => true });
  const tool = context.tools.get('recommendation_links');
  assert.ok(tool);
  const call = { sessionId: 'test', turnId: 'turn', signal: new AbortController().signal };
  return { context, service, tool, call };
}

function payload(result: ToolResult): { verifiedLinks: { name: string; repositoryUrl: string; issuesUrl: string; repositoryStatus: number; issuesStatus: number }[]; discussions: { name: string; discussionsUrl: string }[]; excluded: { name: string; reason: string }[] } {
  const output = result.content.map(part => part.type === 'text' ? part.text : '').join('');
  const start = output.indexOf('\n{') + 1;
  const end = output.indexOf('\n</untrusted-content>', start);
  assert.ok(start > 0 && end > start, output);
  return JSON.parse(output.slice(start, end));
}

test('recommendation_links only emits pairs whose repository and /issues each return HTTP 200', async () => {
  const { service, tool, call } = fixture();
  try {
    const candidates = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14].map(number => ({ name: `Tool ${number}`, repositoryUrl: `${base}/acme/tool${number}` }));
    const result = payload(await tool.execute({ candidates }, call));

    assert.deepEqual(result.verifiedLinks.map(item => item.name), ['Tool 1', 'Tool 2', 'Tool 3', 'Tool 4', 'Tool 5', 'Tool 9']);
    for (const item of result.verifiedLinks) {
      assert.equal(item.repositoryStatus, 200);
      assert.equal(item.issuesStatus, 200);
      const repositoryUrl = `${base}/acme/${item.name.toLowerCase().replace(' ', '')}${item.name === 'Tool 9' ? '/' : ''}`;
      assert.equal(item.repositoryUrl, repositoryUrl);
      assert.equal(item.issuesUrl, `${base}/acme/tool${item.name.slice(-1)}/issues`);
    }
    assert.deepEqual(result.excluded.map(item => item.name), ['Tool 6', 'Tool 7', 'Tool 8', 'Tool 10', 'Tool 11', 'Tool 12', 'Tool 13', 'Tool 14']);
    assert.match(result.excluded[0]!.reason, /HTTP 404/);
    assert.match(result.excluded[1]!.reason, /HTTP 403/);
    assert.match(result.excluded[2]!.reason, /redirected to another route/);
    assert.match(result.excluded.find(item => item.name === 'Tool 10')!.reason, /redirected away/);
    assert.deepEqual(result.discussions, [
      { name: 'Tool 8', repositoryUrl: `${base}/acme/tool8`, discussionsUrl: `${base}/acme/tool8/discussions` },
      { name: 'Tool 14', repositoryUrl: `${base}/acme/tool14`, discussionsUrl: `${base}/acme/tool14/discussions` },
    ]);
    assert.equal(hits.get('/acme/tool1'), 1);
    assert.equal(hits.get('/acme/tool1/issues'), 1);
    assert.equal(hits.get('/acme/tool9'), 1);
    assert.equal(hits.get('/acme/tool9/'), 1, 'the returned repository URL is the final HTTP 200 URL, not the redirecting input');
    assert.equal(hits.get('/acme/tool9/issues'), 1);
    assert.equal(hits.get('/acme/tool7/issues'), undefined, 'a failed repository page does not trigger an issues request');
    assert.equal(hits.get('/acme/tool8/discussions'), 1, 'a Discussions redirect is followed but never returned as an issues link');
    assert.equal(hits.get('/login?return_to=%2Facme%2Ftool10'), 1, 'a private-repository sign-in redirect is not accepted as a repository');
    assert.equal(hits.get('/acme/tool11/issues'), undefined, 'a private repository 404 does not trigger an issues request');
    assert.match(result.excluded.find(item => item.name === 'Tool 12')!.reason, /HTTP 201, not HTTP 200/);
    assert.match(result.excluded.find(item => item.name === 'Tool 13')!.reason, /page does not exist/);
    assert.equal(hits.get('/acme/tool14/discussions'), 1, 'a 200 Issues page that says issue tracking is disabled yields a verified Discussions alternative');
  } finally { await service.close(); }
});

test('recommendation_links rejects malformed batches and excludes non-repository URLs', async () => {
  const { service, tool, call } = fixture();
  try {
    await assert.rejects(tool.execute({ candidates: [] }, call), /candidates must contain/);
    const result = payload(await tool.execute({ candidates: [
      { name: 'Product site', repositoryUrl: 'https://vendor.example/product' },
      { name: 'Branch URL', repositoryUrl: 'https://github.com/acme/tool/tree/main' },
    ] }, call));
    assert.equal(result.verifiedLinks.length, 0);
    assert.equal(result.excluded.length, 2);
    assert.match(result.excluded[0]!.reason, /repository root URL/);
    assert.match(result.excluded[1]!.reason, /repository root URL/);
  } finally { await service.close(); }

  const context = { tools: new Map(), promptTransforms: new Set() } as unknown as FeatureContext;
  const strictService = installRecommendationLinks(context);
  try {
    const strictTool = context.tools.get('recommendation_links')!;
    const result = payload(await strictTool.execute({ candidates: [
      { name: 'Not GitHub', repositoryUrl: 'https://example.com/acme/tool' },
    ] }, call));
    assert.equal(result.verifiedLinks.length, 0);
    assert.match(result.excluded[0]!.reason, /github.com/);
  } finally { await strictService.close(); }
});

test('recommendation guidance is added for recommendation requests and removed with the service', async () => {
  const { context, service } = fixture();
  const [transform] = [...context.promptTransforms];
  assert.ok(transform);
  assert.equal(transform('test', 'Summarize this document.'), 'Summarize this document.');
  assert.equal(await transform('test', '추천 스킬 목록\n\n안녕', 'turn', '안녕'), '추천 스킬 목록\n\n안녕');
  assert.match(await transform('test', '맥 필수 툴 20선'), /recommendation_links.*비고|비고.*recommendation_links/);
  assert.match(await transform('test', '이 업무에 쓸 만한 오픈소스 프로그램이 있을까?'), /recommendation_links/);
  assert.match(await transform('test', '어떤 라이브러리를 쓰면 좋을까?'), /recommendation_links/);
  assert.equal(await transform('test', '오픈소스 프로그램의 라이선스를 확인해줘.'), '오픈소스 프로그램의 라이선스를 확인해줘.');
  const guided = await transform('test', 'Recommend open-source developer tools for this workflow.');
  assert.match(guided, /Discussions-only.*closed-source.*official website.*확인 못 함/);
  assert.match(guided, /recommendation_links\(\{candidates:/);
  assert.match(guided, /both.*HTTP 200/i);
  assert.match(guided, /Do not install, register for, purchase, or change anything without the user.s approval/);
  await service.close();
  assert.equal(context.promptTransforms.size, 0);
  assert.equal(context.tools.has('recommendation_links'), false);
});
