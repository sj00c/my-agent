import test from 'node:test';
import assert from 'node:assert/strict';
import { deepSearchInput, documentLinks, runDeepSearch, siteOf } from './deep-search.js';
import type { ReadPage } from './source-check.js';
import { FeatureError } from './feature-context.js';

// Thursday 2026-11-19 15:00 local time: the window is 2026-11-18 00:00 → now.
const NOW = new Date(2026, 10, 19, 15, 0);
const rfc = (date: Date) => date.toUTCString();

const googleItem = (title: string, publisher: string, site: string, at: Date, id: string) => `<item><title>${title} - ${publisher}</title>
<link>https://news.google.com/rss/articles/${id}?oc=5</link><pubDate>${rfc(at)}</pubDate><source url="${site}">${publisher}</source></item>`;

const KR_NEWS = `<rss><channel>
${googleItem('정부, AI 과학 전략 발표', '연합뉴스', 'https://www.yna.co.kr', new Date(2026, 10, 19, 10, 0), 'yna1')}
${googleItem('AI 과학 전략 후기', '어떤 블로그', 'https://blog.naver.com', new Date(2026, 10, 19, 11, 0), 'blog1')}
${googleItem('작년 AI 과학 전략', '전자신문', 'https://www.etnews.com', new Date(2026, 10, 16, 9, 0), 'old1')}
${googleItem('정부, AI 과학 전략 발표', '뉴시스', 'https://www.newsis.com', new Date(2026, 10, 19, 9, 0), 'dup1')}
<item><title>날짜 없는 기사 - 매체</title><link>https://news.google.com/rss/articles/nodate</link><source url="https://x.example">매체</source></item>
</channel></rss>`;
const US_NEWS = `<rss><channel>${googleItem('DOE expands Genesis Mission', 'Reuters', 'https://www.reuters.com', new Date(2026, 10, 18, 20, 0), 'reu1')}</channel></rss>`;
const KOREA_KR = `<ul><li><a href="/briefing/pressReleaseView.do?newsId=1001&pageIndex=1"><span class="text"><strong>AI 과학 전략 수립</strong>
<span class="lead">과학기술정보통신부는 AI 과학 전략을 발표했다.</span><span class="source"><span>2026-11-19</span><span>과학기술정보통신부</span></span></span></a></li>
<li><a href="/briefing/pressReleaseView.do?newsId=1000"><strong>지난 발표</strong><span class="lead">x</span><span class="source"><span>2026-11-10</span><span>교육부</span></span></a></li></ul>`;
const FEDERAL = JSON.stringify({ results: [{ title: 'Genesis Mission Notice', publication_date: '2026-11-18', agencies: [{ name: 'Energy Department' }], html_url: 'https://www.federalregister.gov/d/2026-1', type: 'Notice' }] });
const WHITE_HOUSE = `<rss><channel>
<item><title>Advancing the Genesis Mission</title><link>https://www.whitehouse.gov/presidential-actions/2026/11/genesis/</link><pubDate>${rfc(new Date(2026, 10, 18, 12, 0))}</pubDate><description>order</description></item>
<item><title>Unrelated Proclamation</title><link>https://www.whitehouse.gov/presidential-actions/2026/11/other/</link><pubDate>${rfc(new Date(2026, 10, 19, 8, 0))}</pubDate></item>
</channel></rss>`;

function fakeFetch(calls: string[]): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    calls.push(`${init?.method ?? 'GET'} ${url}`);
    const text = (body: string) => new Response(body, { status: 200 });
    if (url.startsWith('https://news.google.com/rss/search') && url.includes('ceid=KR')) return text(KR_NEWS);
    if (url.startsWith('https://news.google.com/rss/search')) return text(US_NEWS);
    if (url.startsWith('https://www.korea.kr/briefing/pressReleaseList.do')) return text(KOREA_KR);
    if (url.startsWith('https://www.federalregister.gov/api/')) return text(FEDERAL);
    if (url === 'https://www.whitehouse.gov/presidential-actions/feed/') return text(WHITE_HOUSE);
    const article = /^https:\/\/news\.google\.com\/rss\/articles\/(\w+)$/.exec(url);
    if (article) return text(`<c-wiz><div jscontroller="x" data-n-a-sg="SIG-${article[1]}" data-n-a-ts="1763500000"></div></c-wiz>`);
    if (url.startsWith('https://news.google.com/_/DotsSplashUi/data/batchexecute')) {
      const request = JSON.parse(new URLSearchParams(String(init?.body)).get('f.req')!) as string[][][];
      const id = (JSON.parse(request[0]![0]![1]!) as unknown[])[2];
      const target = id === 'yna1' ? 'https://www.yna.co.kr/view/AKR1' : `https://news.example/${String(id)}`;
      return text(`)]}'\n\n${JSON.stringify([['wrb.fr', 'Fbv4je', JSON.stringify(['garturlres', target, 1])]])}`);
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
}

const page = (url: string, extra: Partial<ReadPage> = {}): ReadPage => ({
  url, finalUrl: url, status: 200, kind: 'html', title: null, siteName: null, publishedAt: null, description: null, text: '', links: [],
  tier: 'other', tierLabel: '기타 웹사이트', notes: [], ...extra,
});

test('deep_search input needs a question and phrases for the chosen scope', () => {
  assert.throws(() => deepSearchInput({ question: ' ' }), FeatureError);
  assert.throws(() => deepSearchInput({ question: 'q', englishQueries: ['Genesis'], scope: 'domestic' }), /koreanQueries/);
  assert.throws(() => deepSearchInput({ question: 'q', koreanQueries: ['a'], days: 0 }), /days/);
  assert.deepEqual(deepSearchInput({ question: ' 질문 ', koreanQueries: ['AI  전략', 'AI 전략'], englishQueries: ['x'] }),
    { question: '질문', koreanQueries: ['AI 전략'], englishQueries: ['x'], days: 2, scope: 'both', follow: true });
});

test('deep_search keeps only items published in the window, drops blogs, and follows articles to their documents', async () => {
  const calls: string[] = [];
  const reads: string[] = [];
  const read = async (url: string): Promise<ReadPage | { failure: string }> => {
    reads.push(url);
    if (url === 'https://www.yna.co.kr/view/AKR1') return page(url, { tier: 'major_news', links: [
      { url: 'https://www.msit.go.kr/bbs/view.do?nttSeqNo=77', text: 'AI 과학 전략 보도자료' },
      { url: 'https://www.msit.go.kr/', text: '과학기술정보통신부' },
      { url: 'https://www.korea.kr/about', text: '소개' },
      { url: 'https://www.yna.co.kr/files/AI전략.hwpx', text: 'AI 과학 전략.hwpx' },
      { url: 'https://www.yna.co.kr/files/AI전략.pdf', text: 'AI 과학 전략.pdf' },
    ] });
    if (url === 'https://www.yna.co.kr/files/AI전략.pdf') return page(url, { kind: 'pdf', title: 'AI 과학 전략(안)', publishedAt: 'D:20261118090000' });
    if (url === 'https://www.msit.go.kr/bbs/view.do?nttSeqNo=77') return page(url, { title: 'AI 과학 전략 발표', siteName: '과학기술정보통신부', publishedAt: '2026-11-19', tier: 'official', tierLabel: '정부·공공기관' });
    return page(url);
  };
  const report = await runDeepSearch(
    deepSearchInput({ question: 'AI 과학 전략', koreanQueries: ['AI 과학 전략'], englishQueries: ['Genesis Mission'] }),
    { fetch: fakeFetch(calls), now: () => NOW, read }, AbortSignal.timeout(5000),
  );
  const titles = report.found.map(item => item.title);
  assert.ok(titles.includes('정부, AI 과학 전략 발표') && titles.includes('DOE expands Genesis Mission') && titles.includes('AI 과학 전략 수립'));
  assert.ok(titles.includes('[Notice] Genesis Mission Notice') && titles.includes('Advancing the Genesis Mission'));
  for (const gone of ['AI 과학 전략 후기', '작년 AI 과학 전략', '지난 발표', 'Unrelated Proclamation', '날짜 없는 기사']) assert.ok(!titles.includes(gone), gone);
  assert.equal(titles.filter(title => title === '정부, AI 과학 전략 발표').length, 1, 'the same story from two outlets is listed once');
  // Newest first.
  const times = report.found.map(item => item.at.getTime());
  assert.deepEqual(times, [...times].sort((a, b) => b - a));
  // Query windows are the request day and the day before.
  assert.ok(calls.some(call => call.includes('startDate=2026-11-18&endDate=2026-11-19')));
  assert.ok(calls.some(call => call.includes('when%3A2d') || call.includes('when:2d')));
  assert.ok(calls.some(call => call.includes(encodeURIComponent('conditions[publication_date][gte]') + '=2026-11-18')));

  // The Google link was decoded, the article opened, and its cited documents followed: the PDF over its hwpx twin, the
  // ministry release, but not the ministry home page or the "소개" footer link.
  assert.ok(reads.includes('https://www.yna.co.kr/view/AKR1'));
  const followed = report.primaries.map(primary => primary.url).sort();
  assert.deepEqual(followed, ['https://www.msit.go.kr/bbs/view.do?nttSeqNo=77', 'https://www.yna.co.kr/files/AI전략.pdf']);
  assert.match(report.text, /2026-11-19 · 과학기술정보통신부 \[정부·공공기관\] · AI 과학 전략 발표/);
  assert.match(report.text, /2026-11-18 · www\.yna\.co\.kr \[기타 웹사이트\] · AI 과학 전략\(안\)\n/);
  assert.match(report.text, /← 연합뉴스 "정부, AI 과학 전략 발표"/);
  assert.match(report.text, /블로그·커뮤니티·SNS 1건/);
  assert.match(report.text, /^<untrusted-content>$/m);
});

test('deep_search reports a failing source instead of failing the search', async () => {
  const broken = (async (input: string | URL | Request) => String(input).includes('federalregister') ? new Response('', { status: 503 }) : fakeFetch([])(input)) as typeof fetch;
  const report = await runDeepSearch(deepSearchInput({ question: 'g', englishQueries: ['Genesis Mission'], scope: 'foreign', follow: false }), { fetch: broken, now: () => NOW }, AbortSignal.timeout(5000));
  assert.deepEqual(report.failures, ['Federal Register "Genesis Mission": HTTP 503']);
  assert.ok(report.found.some(item => item.title === 'DOE expands Genesis Mission'));
  assert.match(report.text, /가져오지 못한 곳: Federal Register/);
});

test('document links treat subdomains as one site and skip menus', () => {
  assert.equal(siteOf('news.fnal.gov'), 'fnal.gov');
  assert.equal(siteOf('www.msit.go.kr'), 'msit.go.kr');
  const links = documentLinks(page('https://news.fnal.gov/2026/11/genesis/', { links: [
    { url: 'https://www.fnal.gov/pub/about/index.html', text: 'About' },
    { url: 'https://www.fnal.gov/genesis-mission-report', text: 'Genesis Mission report' },
    { url: 'https://www.energy.gov/genesis-mission', text: 'DOE Genesis Mission' },
    { url: 'https://www.energy.gov/', text: 'Energy.gov Genesis' },
  ] }), 'FemtoMind advances Genesis Mission');
  assert.deepEqual(links.map(link => link.url), ['https://www.energy.gov/genesis-mission']);
});
