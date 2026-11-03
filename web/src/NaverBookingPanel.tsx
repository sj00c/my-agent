import { useEffect, useState } from 'react';
import type { CalendarFeedInfo, NaverLoginStatus, NaverLookup, NaverSlotsResult, NaverWatchInfo } from '../../shared/naver-booking';
import { openActivity } from './activity';
import { SECURE_STORE, SECURE_STORE_EN } from './platform';
import { ComputerPanel } from './ComputerPanel';
import { Icon } from './Icon';
import type { Translate } from './shell-locale';
import { api, errorMessage } from './use-session';
import './connectors.css';

const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
const WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const PAYMENT_BADGE: Record<string, [string, string]> = { onsite: ['현장 결제', 'Pay at shop'], prepay: ['선결제', 'Prepay'], deposit: ['예약금', 'Deposit'], post_charge: ['결제수단 등록', 'Card on file'], unknown: ['결제 확인 필요', 'Check payment'] };
type Act = (action: () => Promise<unknown>) => Promise<boolean>;

function ShopLookup({ sessionId, busy, act, t }: { sessionId: string | null; busy: boolean; act: Act; t: Translate }) {
  const [url, setUrl] = useState('');
  const [shop, setShop] = useState<NaverLookup | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [slots, setSlots] = useState<NaverSlotsResult | null>(null);
  const [watch, setWatch] = useState({ days: '7', earliest: '', latest: '', mode: 'notify', intervalMinutes: '10', useCalendar: false, durationMinutes: '60' });
  const set = (patch: Partial<typeof watch>) => setWatch(current => ({ ...current, ...patch }));
  const items = shop ? (selected.length ? selected : shop.items.filter(item => !item.closed).map(item => item.bizItemId)) : [];
  return <article className="connector-card">
    <div className="connector-title"><h3><Icon name="storefront" size={14} /> {t('매장 찾기', 'Find a shop')}</h3></div>
    <form onSubmit={event => { event.preventDefault(); void act(async () => { const result = await api<NaverLookup>('/api/naver-booking/lookup', json('POST', { url })); setShop(result); setSelected(result.selectedItemId ? [result.selectedItemId] : []); setSlots(null); }); }}>
      <div className="connector-actions">
        <label>{t('네이버 지도·플레이스·예약 주소', 'Naver map, place or booking URL')}<input required value={url} onChange={event => setUrl(event.target.value)} placeholder="https://map.naver.com/p/entry/place/…" /></label>
        <button disabled={busy}>{t('불러오기', 'Look up')}</button>
      </div>
    </form>
    {shop && <div className="connector-fields">
      <p><strong>{shop.business.name}</strong> · {shop.business.address}</p>
      <p><small>{shop.business.confirmation === 'instant' ? t('바로확정', 'Instant confirmation') : shop.business.confirmation === 'request' ? t('업체 확인 후 확정', 'Confirmed by the shop') : t('확정 방식 확인 필요', 'Confirmation type unknown')} · businessId {shop.business.businessId}{shop.business.placeId ? ` · placeId ${shop.business.placeId}` : ''} · <a href={shop.business.bookingUrl} target="_blank" rel="noreferrer">{t('예약 페이지', 'Booking page')}</a></small></p>
      <ul className="connector-accounts">{shop.items.map(item => <li key={item.bizItemId} className="connector-account">
        <label className="connector-check"><input type="checkbox" checked={selected.includes(item.bizItemId)} onChange={event => setSelected(current => event.target.checked ? [...current, item.bizItemId] : current.filter(id => id !== item.bizItemId))} />
          <span><strong>{item.name}</strong> <small>({item.bizItemId}) · {t(...PAYMENT_BADGE[item.paymentMode]!)}{item.closed ? ` · ${t('예약 마감', 'Closed')}` : ''}{item.holidayRules.length ? ` · ${t('휴무', 'Off')}: ${item.holidayRules.join(', ')}` : ''}</small><br /><small>{item.paymentLabel}{item.desc ? ` — ${item.desc}` : ''}</small></span>
        </label>
      </li>)}</ul>
      {shop.items.some(item => item.paymentMode !== 'onsite') && <p className="connector-help">{t('예약 시 결제가 필요한 상품은 봇이 결제하지 않습니다. 확인 화면까지 준비한 뒤 실시간 화면에서 직접 결제하도록 안내합니다.', 'The bot never pays. For items needing payment at booking it prepares the confirmation screen and asks you to pay in the live view.')}</p>}
      {shop.menus && shop.menus.length > 0 && <details><summary>{t('시술 메뉴', 'Menus')} ({shop.menus.reduce((sum, category) => sum + category.options.length, 0)})</summary>
        <ul>{shop.menus.map(category => <li key={category.categoryId}><small><strong>{category.name}</strong>: {category.options.map(option => `${option.name}${option.price !== null ? ` ${option.price.toLocaleString('ko-KR')}원` : ''}${option.soldOut ? ` (${t('품절', 'sold out')})` : ''}`).join(' · ')}</small></li>)}</ul>
      </details>}
      <div className="connector-actions">
        <button type="button" disabled={busy || !items.length} onClick={() => void act(async () => setSlots(await api<NaverSlotsResult>('/api/naver-booking/slots', json('POST', { businessId: shop.business.businessId, bizItemIds: items }))))}>{t('다음 7일 빈 시간 보기', 'Open times (7 days)')}</button>
        <small>{selected.length ? t(`${selected.length}개 선택`, `${selected.length} selected`) : t('전체 상품', 'All items')}</small>
      </div>
      {slots && <ul>{slots.items.map(item => <li key={item.bizItemId}><strong>{item.name}</strong>{item.note ? <small> — {item.note}</small> : !item.days.length ? <small> — {t('열린 시간 없음', 'No open times')}</small> : <ul>{item.days.map(day => <li key={day.date}><small>{day.date}({day.weekday}) {day.times.slice(0, 10).join(' ')}{day.times.length > 10 ? ` +${day.times.length - 10}` : ''}</small></li>)}</ul>}</li>)}
        {slots.excludedHolidays.length > 0 && <li><small>{t('공휴일 휴무 제외', 'Public holidays excluded')}: {slots.excludedHolidays.join(', ')}</small></li>}
      </ul>}
      {sessionId ? <form onSubmit={event => {
        event.preventDefault();
        void act(() => api('/api/naver-booking/watches', json('POST', {
          sessionId, businessId: shop.business.businessId, bizItemIds: selected.length ? selected : undefined, days: Number(watch.days), earliest: watch.earliest || undefined, latest: watch.latest || undefined,
          mode: watch.mode, intervalMinutes: Number(watch.intervalMinutes), useCalendar: watch.useCalendar, durationMinutes: watch.useCalendar ? Number(watch.durationMinutes) : undefined,
        })));
      }}>
        <details><summary>{t('빈 자리 감시 추가', 'Watch for openings')}</summary>
          <div className="connector-fields">
            <div className="connector-actions">
              <label>{t('앞으로 며칠 (1–14)', 'Days ahead (1–14)')}<input inputMode="numeric" value={watch.days} onChange={event => set({ days: event.target.value })} /></label>
              <label>{t('가장 이른 시작', 'Earliest start')}<input type="time" value={watch.earliest} onChange={event => set({ earliest: event.target.value })} /></label>
              <label>{t('가장 늦은 시작', 'Latest start')}<input type="time" value={watch.latest} onChange={event => set({ latest: event.target.value })} /></label>
            </div>
            <div className="connector-actions">
              <label>{t('알림 방식', 'Mode')}<select value={watch.mode} onChange={event => set({ mode: event.target.value })}><option value="notify">{t('알리기만', 'Notify only')}</option><option value="ask">{t('예약할지 물어보기', 'Ask to reserve')}</option></select></label>
              <label>{t('확인 주기 (분, 최소 5)', 'Interval (min, ≥5)')}<input inputMode="numeric" value={watch.intervalMinutes} onChange={event => set({ intervalMinutes: event.target.value })} /></label>
            </div>
            <label className="connector-check"><input type="checkbox" checked={watch.useCalendar} onChange={event => set({ useCalendar: event.target.checked })} />{t('내 캘린더가 비어 있는 시간만', 'Only when my calendar is free')}</label>
            {watch.useCalendar && <label>{t('소요 시간 (분)', 'Duration (min)')}<input inputMode="numeric" value={watch.durationMinutes} onChange={event => set({ durationMinutes: event.target.value })} /></label>}
            <p><small>{t('만들 때 이미 열린 시간은 알리지 않고, 새로 열린 시간만 한 번씩 봇에게 전달합니다. 봇은 감시 알림만으로 예약하지 않으며, 예약은 항상 승인 카드를 거칩니다.', 'Times already open at creation are not announced; each newly opened time is posted once. The bot never reserves from a watch alone; reserving always needs your approval.')}</small></p>
            <button disabled={busy}>{t('감시 시작', 'Start watching')}</button>
          </div>
        </details>
      </form> : <p className="connector-help">{t('감시를 만들려면 먼저 봇을 선택하세요.', 'Select a bot to create a watch.')}</p>}
    </div>}
  </article>;
}

function Calendars({ sessionId, feeds, busy, act, t }: { sessionId: string; feeds: CalendarFeedInfo[]; busy: boolean; act: Act; t: Translate }) {
  const [form, setForm] = useState({ label: '', url: '' });
  return <article className="connector-card">
    <div className="connector-title"><h3><Icon name="calendar" size={14} /> {t('내 캘린더 (빈 시간 확인용)', 'My calendars (for free time)')}</h3><span>{feeds.length}</span></div>
    <p className="connector-help">{t(`Google 캘린더: 설정 → 내 캘린더 설정 → 캘린더 통합 → "iCal 형식의 비공개 주소". iCloud: 캘린더 공유 → 공개 캘린더 링크(webcal://). 주소는 ${SECURE_STORE}에만 저장되고 봇에게는 빈 시간만 전달됩니다(일정 제목은 전달하지 않음).`, `Google Calendar: Settings → calendar → Integrate → "Secret address in iCal format". iCloud: share → public link (webcal://). The address is stored only in ${SECURE_STORE_EN}; the bot only sees free time, never event titles.`)}</p>
    <ul className="connector-accounts">{feeds.map(feed => <li key={feed.id} className="connector-account">
      <div className="connector-actions"><h3>{feed.label}</h3><small>{feed.host}{feed.eventCount !== null ? ` · ${t('일정', 'events')} ${feed.eventCount}` : ''}{feed.lastFetchedAt ? ` · ${new Date(feed.lastFetchedAt).toLocaleString()}` : ''}</small>
        <button disabled={busy} onClick={() => { if (window.confirm(t(`"${feed.label}" 캘린더 연결을 해제할까요? ${SECURE_STORE}의 주소도 삭제됩니다.`, `Remove "${feed.label}"? Its address is deleted from ${SECURE_STORE_EN}.`))) void act(() => api(`/api/naver-booking/calendars/${feed.id}`, { method: 'DELETE' })); }}><Icon name="trash" size={13} /> {t('삭제', 'Remove')}</button></div>
      {feed.lastError && <p className="connector-error">{feed.lastError}</p>}
    </li>)}</ul>
    <form onSubmit={event => { event.preventDefault(); void act(() => api('/api/naver-booking/calendars', json('POST', { sessionId, ...form }))).then(saved => { if (saved) setForm({ label: '', url: '' }); }); }}>
      <div className="connector-actions">
        <label>{t('이름', 'Name')}<input required maxLength={60} value={form.label} onChange={event => setForm({ ...form, label: event.target.value })} placeholder={t('개인', 'Personal')} /></label>
        <label>{t('비공개 iCal 주소', 'Private iCal address')}<input required type="password" autoComplete="off" value={form.url} onChange={event => setForm({ ...form, url: event.target.value })} placeholder="https://calendar.google.com/calendar/ical/…/basic.ics" /></label>
        <button disabled={busy}>{t('확인 후 추가', 'Verify & add')}</button>
      </div>
    </form>
  </article>;
}

function WatchCard({ watch, busy, act, t }: { watch: NaverWatchInfo; busy: boolean; act: Act; t: Translate }) {
  const constraints = [
    watch.window.days ? t(`앞으로 ${watch.window.days}일`, `next ${watch.window.days} days`) : `${watch.window.from}~${watch.window.to}`,
    watch.constraints.weekdays?.length ? watch.constraints.weekdays.map(day => WEEKDAYS[day]).join('') : '',
    watch.constraints.earliest || watch.constraints.latest ? `${watch.constraints.earliest ?? ''}~${watch.constraints.latest ?? ''}` : '',
    watch.constraints.useCalendar ? t(`캘린더 빈 시간 ${watch.constraints.durationMinutes}분`, `calendar-free ${watch.constraints.durationMinutes} min`) : '',
  ].filter(Boolean).join(' · ');
  const recent = watch.lastCheckedAt ? Date.now() - Date.parse(watch.lastCheckedAt) < 60_000 : false;
  return <article className="connector-card">
    <div className="connector-title"><h3>{watch.businessName}</h3><span>{!watch.enabled ? t('일시 중지', 'Paused') : watch.lastError ? t('오류', 'Error') : watch.mode === 'ask' ? t('예약 물어보기', 'Ask') : t('알림', 'Notify')}</span></div>
    <p><small>{watch.itemNames.join(', ')} · {constraints} · {watch.intervalMinutes}{t('분마다', ' min')} · {watch.lastCheckedAt ? `${t('마지막 확인', 'Last check')} ${new Date(watch.lastCheckedAt).toLocaleTimeString()} (${t('조건 맞는 시간', 'matching')} ${watch.lastMatchCount ?? 0})` : t('아직 확인 전', 'Not checked yet')}{watch.nextCheckAt ? ` · ${t('다음', 'Next')} ${new Date(watch.nextCheckAt).toLocaleTimeString()}` : ''}</small></p>
    {watch.lastError && <p className="connector-error">{watch.lastError}</p>}
    <div className="connector-actions">
      <button disabled={busy || !watch.enabled || recent} onClick={() => void act(() => api(`/api/naver-booking/watches/${watch.id}/check`, json('POST', {})))}><Icon name="refresh" size={13} /> {t('지금 확인', 'Check now')}</button>
      <button disabled={busy} onClick={() => void act(() => api(`/api/naver-booking/watches/${watch.id}`, json('PATCH', { enabled: !watch.enabled })))}>{watch.enabled ? t('일시 중지', 'Pause') : t('다시 시작', 'Resume')}</button>
      <button disabled={busy} onClick={() => { if (window.confirm(t(`${watch.businessName} 감시를 삭제할까요?`, `Delete the ${watch.businessName} watch?`))) void act(() => api(`/api/naver-booking/watches/${watch.id}`, { method: 'DELETE' })); }}><Icon name="trash" size={13} /> {t('삭제', 'Delete')}</button>
    </div>
  </article>;
}

function NaverLogin({ sessionId, pending, busy, act, t }: { sessionId: string; pending: { step: string; message: string; at: string } | null; busy: boolean; act: Act; t: Translate }) {
  const [status, setStatus] = useState<NaverLoginStatus | null>(null);
  const [live, setLive] = useState(false);
  useEffect(() => { setStatus(null); setLive(false); }, [sessionId]);
  return <article className="connector-card">
    <div className="connector-title"><h3><Icon name="lock" size={14} /> {t('네이버 로그인 (봇 컴퓨터)', 'Naver login (bot computer)')}</h3><span>{status?.loggedIn === true ? t('로그인됨', 'Signed in') : status?.loggedIn === false ? t('로그인 필요', 'Sign-in needed') : t('확인 전', 'Unknown')}</span></div>
    {pending && <p className="connector-error" role="alert"><strong>{t('사용자 확인 필요', 'Your action needed')} · {pending.step}</strong><br />{pending.message}</p>}
    <p className="connector-help">{t('예약·내 예약·취소는 이 봇 전용 브라우저의 네이버 로그인을 사용합니다. 실시간 화면에서 "직접 제어"를 눌러 직접 로그인하세요. 봇은 로그인 비밀번호와 결제 비밀번호(PIN)를 입력·저장하지 않으며, 보안문자·추가 인증·결제 단계에서는 멈추고 이 화면에서 직접 하도록 안내합니다.', 'Reservations use this bot’s own browser login. Use "Take control" in the live view to sign in yourself. The bot never types or stores login or payment passwords (PIN) and stops at CAPTCHA, extra verification and payment steps for you to finish here.')}</p>
    {status && <p><small>{status.detail}</small></p>}
    <div className="connector-actions">
      <button disabled={busy} onClick={() => void act(async () => setStatus(await api<NaverLoginStatus>('/api/naver-booking/login-status', json('POST', { sessionId }))))}>{t('로그인 상태 확인', 'Check login')}</button>
      <button type="button" onClick={() => setLive(value => !value)}><Icon name="display" size={13} /> {live ? t('실시간 화면 닫기', 'Hide live view') : t('실시간 화면 열기', 'Open live view')}</button>
    </div>
    {live && <ComputerPanel sessionId={sessionId} />}
  </article>;
}

/** Plugins → 네이버 예약: shop lookup and open times, private calendar feeds, slot watches and the bot browser's Naver login. */
export function NaverBookingPanel({ sessionId, t }: { sessionId: string | null; t: Translate }) {
  const [feeds, setFeeds] = useState<CalendarFeedInfo[]>([]);
  const [watches, setWatches] = useState<NaverWatchInfo[]>([]);
  const [pending, setPending] = useState<{ step: string; message: string; at: string } | null>(null);
  const [keychain, setKeychain] = useState(true);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const load = async () => {
    if (!sessionId) { setFeeds([]); setWatches([]); setPending(null); return; }
    const query = `?sessionId=${encodeURIComponent(sessionId)}`;
    const [calendars, watchList, status] = await Promise.all([
      api<{ feeds: CalendarFeedInfo[] }>(`/api/naver-booking/calendars${query}`), api<{ watches: NaverWatchInfo[] }>(`/api/naver-booking/watches${query}`), api<{ pending: typeof pending; keychain: boolean }>(`/api/naver-booking/status${query}`),
    ]);
    setFeeds(calendars.feeds); setWatches(watchList.watches); setPending(status.pending); setKeychain(status.keychain);
  };
  useEffect(() => {
    let alive = true;
    const reload = () => { void load().catch(reason => { if (alive) setError(errorMessage(reason)); }); };
    reload();
    const events = openActivity();
    events.addEventListener('feature', event => {
      try { const data: unknown = JSON.parse(event.data); if (data && typeof data === 'object' && 'topic' in data && data.topic === 'naver-booking' && (!('sessionId' in data) || data.sessionId === sessionId)) reload(); } catch { /* Ignore malformed frames. */ }
    });
    return () => { alive = false; events.close(); };
  }, [sessionId]);
  const act: Act = async action => {
    setBusy(true); setError('');
    try { await action(); await load(); return true; }
    catch (reason) { setError(errorMessage(reason)); return false; }
    finally { setBusy(false); }
  };
  return <section className="connections-panel" aria-label={t('네이버 예약', 'Naver Booking')}>
    <header><h2>{t('네이버 예약', 'Naver Booking')}</h2><p>{t('봇이 네이버 예약 매장의 빈 시간을 조회하고(naver_booking_lookup·slots), 내 캘린더와 맞춰 후보를 고르고(naver_booking_plan), 새로 열린 자리를 감시합니다. 실제 예약·취소(naver_booking_reserve·cancel)는 날짜·시간·디자이너·메뉴를 확인·수정할 수 있는 승인 카드를 거치고, 확정 직전 화면 내용을 다시 대조해 다르면 중단합니다. 현장 결제 매장만 자동으로 완료되며 결제가 필요한 예약은 직접 결제해야 합니다.', 'The bot looks up open times (naver_booking_lookup/slots), matches them with your calendar (naver_booking_plan) and watches for openings. Reserving or cancelling (naver_booking_reserve/cancel) always goes through an editable approval card and re-checks the screen right before the final click. Only pay-at-shop bookings complete automatically; anything needing payment is left for you.')}</p></header>
    {error && <p className="connector-error" role="alert">{error}</p>}
    <ShopLookup sessionId={sessionId} busy={busy} act={act} t={t} />
    {sessionId ? <>
      <NaverLogin sessionId={sessionId} pending={pending} busy={busy} act={act} t={t} />
      {keychain ? <Calendars sessionId={sessionId} feeds={feeds} busy={busy} act={act} t={t} /> : <p role="alert">{t(`캘린더 주소 저장에는 ${SECURE_STORE} 사용이 필요합니다.`, `Calendar addresses need ${SECURE_STORE_EN}.`)}</p>}
      <div className="connector-title"><h3>{t('빈 자리 감시', 'Slot watches')}</h3><span>{watches.length}</span></div>
      {!watches.length && <p><small>{t('감시가 없습니다. 위에서 매장을 불러온 뒤 추가하거나 봇에게 부탁하세요.', 'No watches yet. Add one from a looked-up shop above or ask the bot.')}</small></p>}
      {watches.map(watch => <WatchCard key={watch.id} watch={watch} busy={busy} act={act} t={t} />)}
    </> : <p className="connector-help">{t('로그인 상태, 캘린더, 감시는 봇별로 관리됩니다. 먼저 봇을 선택하세요.', 'Login, calendars and watches are per bot. Select a bot first.')}</p>}
  </section>;
}
