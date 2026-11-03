import { useEffect, useState } from 'react';
import { DAANGN_MIN_INTERVAL_MINUTES, type DaangnListing, type DaangnNeedsHuman, type DaangnSearchResult, type DaangnWatch, type DaangnWatchMatch } from '../../shared/daangn';
import { openActivity } from './activity';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import './connectors.css';

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const won = (price: number | null) => price === null ? '가격 없음' : price === 0 ? '나눔' : `${price.toLocaleString('ko-KR')}원`;
const optionalNumber = (value: string) => value.trim() === '' ? undefined : Number(value.replace(/[,\s원]/g, ''));
const emptyWatch = { query: '', region: '', radiusKm: '10', minPrice: '', maxPrice: '', excludeWords: '', onlyOnSale: true, intervalMinutes: '10' };

function ListingRow({ title, price, region, url, thumbnail, note }: { title: string; price: number | null; region: string; url: string; thumbnail: string | null; note?: string }) {
  return <li style={{ display: 'flex', gap: 10, alignItems: 'center' }}>
    {thumbnail && <img src={thumbnail} alt="" width={44} height={44} loading="lazy" referrerPolicy="no-referrer" style={{ objectFit: 'cover', borderRadius: 6, flex: 'none' }} />}
    <span><a href={url} target="_blank" rel="noreferrer">{title || '(제목 없음)'}</a><br /><small>{won(price)} · {region || '동네 미상'}{note ? ` · ${note}` : ''}</small></span>
  </li>;
}

function WatchCard({ sessionId, watch, busy, act, t }: { sessionId: string; watch: DaangnWatch; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; t: Translate }) {
  const [matches, setMatches] = useState<DaangnWatchMatch[] | null>(null);
  const [error, setError] = useState('');
  const base = `/api/daangn/${encodeURIComponent(sessionId)}/watches/${watch.id}`;
  const lastPolled = watch.lastPolledAt ? Date.parse(watch.lastPolledAt) : 0;
  const pollLocked = Date.now() - lastPolled < DAANGN_MIN_INTERVAL_MINUTES * 60_000;
  const range = watch.minPrice !== null || watch.maxPrice !== null ? ` · ${watch.minPrice === null ? '' : won(watch.minPrice)}~${watch.maxPrice === null ? '' : won(watch.maxPrice)}` : '';
  return <article className="connector-card">
    <div className="connector-title"><h3>“{watch.query}”</h3><span>{!watch.enabled ? t('일시 중지', 'Paused') : watch.status === 'polling' ? t('확인 중', 'Checking') : watch.status === 'error' ? t('오류', 'Error') : t('켜짐', 'On')}</span></div>
    <p><small>{watch.region ? `${watch.region.fullName}${watch.radiusKm === null ? '' : ` ${watch.radiusKm}km ${t('이내', 'radius')}`}` : t('동네 미지정(당근 기본 지역)', 'No region (site default)')}{range}{watch.onlyOnSale ? ` · ${t('판매중만', 'On sale only')}` : ''}{watch.excludeWords.length ? ` · ${t('제외', 'Exclude')}: ${watch.excludeWords.join(', ')}` : ''}</small></p>
    <p><small>{watch.intervalMinutes}{t('분마다', ' min interval')} · {t('알린 매물', 'Notified')} {watch.matchCount}{t('건', '')} · {watch.lastPolledAt ? `${t('마지막 확인', 'Last check')} ${new Date(watch.lastPolledAt).toLocaleString()}` : t('아직 확인 전', 'Not checked yet')}{watch.nextPollAt ? ` · ${t('다음', 'Next')} ${new Date(watch.nextPollAt).toLocaleTimeString()}` : ''}</small></p>
    {watch.lastError && <p className="connector-error">{watch.lastError}</p>}
    {error && <p className="connector-error" role="alert">{error}</p>}
    <div className="connector-actions">
      <button disabled={busy || !watch.enabled || pollLocked} title={pollLocked ? t(`당근 확인은 ${DAANGN_MIN_INTERVAL_MINUTES}분에 한 번만 할 수 있습니다.`, `At most once every ${DAANGN_MIN_INTERVAL_MINUTES} minutes.`) : undefined} onClick={() => void act(() => api(`${base}/poll`, json('POST', {})))}>{t('지금 확인', 'Check now')}</button>
      <button disabled={busy} onClick={() => void act(() => api(base, json('PATCH', { enabled: !watch.enabled })))}>{watch.enabled ? t('일시 중지', 'Pause') : t('다시 시작', 'Resume')}</button>
      <button disabled={busy} onClick={() => { if (matches) setMatches(null); else void api<{ matches: DaangnWatchMatch[] }>(`${base}/matches`).then(result => setMatches(result.matches), reason => setError(errorMessage(reason))); }}>{matches ? t('매물 닫기', 'Hide listings') : t('알린 매물 보기', 'Show listings')}</button>
      <button disabled={busy} onClick={() => { if (window.confirm(t(`"${watch.query}" 알림을 삭제할까요?`, `Delete the "${watch.query}" watch?`))) void act(() => api(base, { method: 'DELETE' })); }}>{t('삭제', 'Delete')}</button>
    </div>
    {matches && <ul>{matches.map(item => <ListingRow key={item.listingId} {...item} note={new Date(item.foundAt).toLocaleString()} />)}{!matches.length && <li><small>{t('아직 새로 알린 매물이 없습니다. 만들 때 있던 매물은 알리지 않습니다.', 'No new listings yet. Listings present at creation are not announced.')}</small></li>}</ul>}
  </article>;
}

function AddWatch({ sessionId, busy, act, t }: { sessionId: string; busy: boolean; act(action: () => Promise<unknown>): Promise<boolean>; t: Translate }) {
  const [form, setForm] = useState(emptyWatch);
  const set = (patch: Partial<typeof emptyWatch>) => setForm(current => ({ ...current, ...patch }));
  return <details className="connector-card"><summary>{t('키워드 알림 추가', 'Add keyword watch')}</summary>
    <form onSubmit={event => {
      event.preventDefault();
      void act(() => api(`/api/daangn/${encodeURIComponent(sessionId)}/watches`, json('POST', {
        query: form.query, region: form.region.trim() || undefined, radiusKm: form.region.trim() ? optionalNumber(form.radiusKm) : undefined, minPrice: optionalNumber(form.minPrice), maxPrice: optionalNumber(form.maxPrice),
        excludeWords: form.excludeWords, onlyOnSale: form.onlyOnSale, intervalMinutes: Number(form.intervalMinutes),
      }))).then(saved => { if (saved) setForm(emptyWatch); });
    }}>
      <label>{t('검색어', 'Keyword')}<input required maxLength={100} value={form.query} onChange={event => set({ query: event.target.value })} placeholder="아이패드 에어" /></label>
      <div className="connector-actions">
        <label>{t('동네 (선택: 예 "강남구 역삼동")', 'Region (optional, e.g. "강남구 역삼동")')}<input maxLength={80} value={form.region} onChange={event => set({ region: event.target.value })} /></label>
        <label>{t('반경 km (0 = 제한 없음)', 'Radius km (0 = no limit)')}<input inputMode="decimal" disabled={!form.region.trim()} value={form.radiusKm} onChange={event => set({ radiusKm: event.target.value })} /></label>
      </div>
      <div className="connector-actions">
        <label>{t('최소 가격', 'Min price')}<input inputMode="numeric" value={form.minPrice} onChange={event => set({ minPrice: event.target.value })} placeholder="0" /></label>
        <label>{t('최대 가격', 'Max price')}<input inputMode="numeric" value={form.maxPrice} onChange={event => set({ maxPrice: event.target.value })} /></label>
      </div>
      <label>{t('제외어 (쉼표로 구분)', 'Exclude words (comma separated)')}<input value={form.excludeWords} onChange={event => set({ excludeWords: event.target.value })} placeholder="케이스, 부품, 파손" /></label>
      <label>{t(`확인 주기 (분, ${DAANGN_MIN_INTERVAL_MINUTES} 이상)`, `Interval (minutes, ≥ ${DAANGN_MIN_INTERVAL_MINUTES})`)}<input required inputMode="numeric" value={form.intervalMinutes} onChange={event => set({ intervalMinutes: event.target.value })} /></label>
      <label className="connector-check"><input type="checkbox" checked={form.onlyOnSale} onChange={event => set({ onlyOnSale: event.target.checked })} />{t('판매중인 매물만', 'On-sale listings only')}</label>
      <p><small>{t('지금 있는 매물은 기준으로만 기록하고, 이후 새로 올라온 매물만 이 봇의 대화로 알립니다(승인 없이 알림만). 매물 제목은 판매자가 쓴 신뢰할 수 없는 내용으로 표시됩니다.', 'Current listings become a silent baseline; only newly posted listings are announced in this bot conversation. Titles are marked as untrusted seller text.')}</small></p>
      <button disabled={busy}>{t('확인 후 추가', 'Check and add')}</button>
    </form>
  </details>;
}

function SearchPreview({ t }: { t: Translate }) {
  const [query, setQuery] = useState('');
  const [region, setRegion] = useState('');
  const [result, setResult] = useState<DaangnSearchResult | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  return <details className="connector-card"><summary>{t('검색 미리보기', 'Search preview')}</summary>
    <form onSubmit={event => {
      event.preventDefault(); setBusy(true); setError('');
      void api<DaangnSearchResult>(`/api/daangn/search?${new URLSearchParams({ q: query, ...(region.trim() ? { region: region.trim() } : {}) })}`)
        .then(setResult, reason => setError(errorMessage(reason))).finally(() => setBusy(false));
    }}>
      <div className="connector-actions">
        <label>{t('검색어', 'Keyword')}<input required maxLength={100} value={query} onChange={event => setQuery(event.target.value)} /></label>
        <label>{t('동네', 'Region')}<input maxLength={80} value={region} onChange={event => setRegion(event.target.value)} placeholder="강남구 역삼동" /></label>
        <button disabled={busy}>{busy ? t('검색 중…', 'Searching…') : t('검색', 'Search')}</button>
      </div>
    </form>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {result && <>
      <p><small>{result.region ? `${result.region.fullName} ${t('반경 10km', 'within 10 km')}` : ''} · {t('판매중', 'On sale')} {result.total}{t('건 중 최신순 30건', ' results, newest 30 shown')}</small></p>
      <ul>{result.listings.map((item: DaangnListing) => <ListingRow key={item.id} {...item} note={[item.distanceKm === null ? '' : `${item.distanceKm}km`, item.boosted ? '끌올' : ''].filter(Boolean).join(' · ') || undefined} />)}</ul>
    </>}
  </details>;
}

function AccountCard({ sessionId, t }: { sessionId: string; t: Translate }) {
  const [profile, setProfile] = useState('');
  const [saved, setSaved] = useState<string | null>(null);
  const [login, setLogin] = useState<{ status: 'logged_in' } | DaangnNeedsHuman | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const settingsUrl = `/api/daangn/${encodeURIComponent(sessionId)}/settings`;
  useEffect(() => {
    let alive = true;
    void api<{ settings: { profileUrl: string | null } }>(settingsUrl).then(result => { if (alive) { setSaved(result.settings.profileUrl); setProfile(result.settings.profileUrl ?? ''); } }).catch(reason => { if (alive) setError(errorMessage(reason)); });
    return () => { alive = false; };
  }, [settingsUrl]);
  const run = (work: () => Promise<void>) => { setBusy(true); setError(''); void work().catch(reason => setError(errorMessage(reason))).finally(() => setBusy(false)); };
  return <article className="connector-card">
    <div className="connector-title"><h3>{t('당근채팅 로그인 · 내 매물', 'Daangn chat login · My listings')}</h3><span>{login?.status === 'logged_in' ? t('로그인됨', 'Logged in') : login ? t('로그인 필요', 'Login needed') : ''}</span></div>
    <p><small>{t('채팅 목록·읽기·보내기는 이 봇의 컴퓨터 브라우저에서 당근채팅(chat.daangn.com)에 로그인되어 있어야 합니다. 로그인은 휴대폰 당근 앱으로 QR을 스캔하는 방식이며, 봇은 비밀번호·인증번호를 입력하지 않습니다. 메시지 보내기는 매번 승인 후, 화면의 상대 닉네임·매물을 다시 확인하고 전송합니다.', 'Chat tools need this bot\'s computer browser logged in to chat.daangn.com by scanning a QR code with the Daangn phone app. The bot never types passwords or codes. Each message is approved first and the on-screen recipient/listing is re-checked before sending.')}</small></p>
    <div className="connector-actions">
      <button disabled={busy} onClick={() => run(async () => setLogin(await api<{ status: 'logged_in' } | DaangnNeedsHuman>(`/api/daangn/${encodeURIComponent(sessionId)}/chat-login`, json('POST', {}))))}>{t('로그인 상태 확인', 'Check login')}</button>
    </div>
    {login && login.status === 'needs_human' && <p role="status"><strong>{login.step}</strong> — {login.instructions}</p>}
    {login?.status === 'logged_in' && <p role="status">{t('봇 브라우저가 당근채팅에 로그인되어 있습니다.', 'The bot browser is logged in to Daangn chat.')}</p>}
    <form onSubmit={event => { event.preventDefault(); run(async () => { const result = await api<{ settings: { profileUrl: string | null } }>(settingsUrl, json('PUT', { profileUrl: profile })); setSaved(result.settings.profileUrl); setProfile(result.settings.profileUrl ?? ''); }); }}>
      <label>{t('내 프로필 (daangn_my_listings용: 프로필 공유 링크 또는 내 매물 주소)', 'My profile (for daangn_my_listings: profile link or one of your listing URLs)')}<input value={profile} maxLength={2000} onChange={event => setProfile(event.target.value)} placeholder="https://www.daangn.com/kr/users/..." /></label>
      <div className="connector-actions"><button disabled={busy}>{t('저장', 'Save')}</button>{saved && <small><a href={saved} target="_blank" rel="noreferrer">{saved}</a></small>}</div>
    </form>
    {error && <p className="connector-error" role="alert">{error}</p>}
  </article>;
}

/** 당근 plugin tab: keyword watches with dedupe, a public search preview, and chat login / profile setup for the selected bot. */
export function DaangnPanel({ sessionId, t }: { sessionId: string | null; t: Translate }) {
  const [watches, setWatches] = useState<DaangnWatch[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const listUrl = sessionId ? `/api/daangn/${encodeURIComponent(sessionId)}/watches` : null;
  useEffect(() => {
    if (!listUrl) return;
    let disposed = false;
    const reload = () => { void api<{ watches: DaangnWatch[] }>(listUrl).then(result => { if (!disposed) setWatches(result.watches); }).catch(reason => { if (!disposed) setError(errorMessage(reason)); }); };
    reload();
    const events = openActivity();
    events.addEventListener('feature', event => {
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'daangn') reload(); } catch { /* Ignore malformed frames. */ }
    });
    const timer = setInterval(reload, 30_000);
    return () => { disposed = true; clearInterval(timer); events.close(); };
  }, [listUrl]);
  async function act(action: () => Promise<unknown>): Promise<boolean> {
    setBusy(true); setError('');
    try { await action(); if (listUrl) setWatches((await api<{ watches: DaangnWatch[] }>(listUrl)).watches); return true; }
    catch (reason) { setError(errorMessage(reason)); return false; }
    finally { setBusy(false); }
  }
  return <section className="connections-panel" aria-label={t('당근', 'Daangn')}>
    <header><h2>{t('당근', 'Daangn')}</h2><p>{t('봇이 당근 중고거래 매물을 검색(daangn_search)·조회(daangn_listing)하고, 키워드 알림(daangn_watch)으로 새 매물을 알려 줍니다. 공개 검색 페이지의 데이터를 일반 브라우저처럼 가져오며, 알림 확인은 5분보다 자주 하지 않고 차단·보안 확인이 나오면 우회하지 않고 멈춥니다.', 'The bot searches (daangn_search) and reads (daangn_listing) Daangn listings and announces new matches through keyword watches (daangn_watch). It reads the public search pages like a normal browser, never checks more often than every 5 minutes, and stops instead of bypassing blocks or CAPTCHAs.')}</p></header>
    {error && <p className="connector-error" role="alert">{error}</p>}
    {sessionId ? <>
      <AddWatch sessionId={sessionId} busy={busy} act={act} t={t} />
      {!watches.length && <p>{t('키워드 알림이 없습니다.', 'No keyword watches.')}</p>}
      {watches.map(watch => <WatchCard key={watch.id} sessionId={sessionId} watch={watch} busy={busy} act={act} t={t} />)}
      <AccountCard sessionId={sessionId} t={t} />
    </> : <p><small>{t('키워드 알림과 로그인은 봇별로 설정합니다. 먼저 봇을 선택하세요.', 'Watches and login are per bot. Select a bot first.')}</small></p>}
    <SearchPreview t={t} />
  </section>;
}
