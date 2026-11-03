import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'puppeteer-core';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService, type LocalTool, type ToolResult } from './feature-context.js';
import { withComputerPage } from './computer.js';
import { platformSecrets, secureStorageSupported, type SecretStorage } from './secrets.js';
import { DEFAULT_ZONE, busyIntervals, dateKey, freeTime, koreanWeekday, localIso, parseClock, parseIcs, parseWhen, resolveZone, wallToEpoch, zoneWall, type Interval, type WorkingHours } from './ics-calendar.js';
import type {
  CalendarFeedInfo, NaverBookingItem, NaverBusiness, NaverConfirmation, NaverItemSlots, NaverLoginStatus, NaverLookup, NaverMenuCategory, NaverPaymentMode,
  NaverSlotsResult, NaverWatchConstraints, NaverWatchInfo,
} from '../shared/naver-booking.js';

/**
 * Naver Booking (네이버 예약) tools. Shop data and open slots come from the same public GraphQL endpoint the
 * mobile booking site uses (no login). Reservations, "my reservations" and cancellation drive the bot's own
 * logged-in computer browser; login, CAPTCHA, extra verification and any payment/PIN step are human-only.
 */

const ZONE = DEFAULT_ZONE; // Naver Booking times are KST.
const GRAPHQL = 'https://m.booking.naver.com/graphql';
const BOOKING_ORIGIN = 'https://m.booking.naver.com';
const USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const MAX_SLOT_DAYS = 14;
const MIN_WATCH_MINUTES = 5;
const MAX_WATCH_BACKOFF_MINUTES = 360;
const FEED_TTL = 5 * 60_000;
const MAX_FEED_BYTES = 10 * 1024 * 1024;
const TTL = { slots: 60_000, business: 5 * 60_000, options: 5 * 60_000, holidays: 12 * 3600_000 } as const;
const NAVER_HOSTS = /(^|\.)(naver\.com|naver\.me)$/;

// ---- Naver GraphQL ------------------------------------------------------------------------------
const QUERIES = {
  business: 'query business($input: BusinessParams) { business(input: $input) { businessId name serviceName businessTypeId bookingConfirmCode placeId addressJson phoneInformationJson isDeleted } }',
  bizItems: 'query bizItems($input: BizItemsParams) { bizItems(input: $input) { bizItemId name desc bizItemType price minMaxPrice { minPrice maxPrice } bookingConfirmCode isOnsitePayment paymentSettingJson isNPayUsed isClosedBooking bookingTimeUnitCode } }',
  businessPaymentSetting: 'query businessPaymentSetting($input: BusinessPaymentSettingParams) { businessPaymentSetting(input: $input) { useImmediateChargingInPostPayment } }',
  option: 'query option($input: OptionParams) { option(input: $input) { categoryId name options { optionId name price normalPrice isSoldOut } } }',
  hourlySchedule: 'query hourlySchedule($scheduleParams: ScheduleParams) { schedule(input: $scheduleParams) { bizItemSchedule { hourly { unitStartTime unitStartDateTime unitBookingCount unitStock isUnitBusinessDay isUnitSaleDay isHoliday } } } }',
  holidaySchedules: 'query holidaySchedules($holidayScheduleParams: HolidayScheduleParams) { holidaySchedules(input: $holidayScheduleParams) { holidayType repetitionType weekNumbers weekdays } }',
  holiday: 'query holiday($holidayParams: HolidayParams) { holiday(input: $holidayParams) }',
} as const;

interface RawBusiness { businessId: string; name: string; serviceName: string | null; businessTypeId: number; bookingConfirmCode: string | null; placeId: string | null; addressJson: { roadAddr?: string; address?: string; jibun?: string } | null; phoneInformationJson: { reprPhone?: string } | null; isDeleted?: boolean }
interface RawItem { bizItemId: string; name: string; desc: string | null; bizItemType: string; price: number | null; minMaxPrice: { minPrice: number | null; maxPrice: number | null } | null; bookingConfirmCode: string | null; isOnsitePayment: boolean | null; paymentSettingJson: { paymentMoment?: string; downPayment?: string | number; postPaymentEnabled?: boolean } | null; isNPayUsed: boolean | null; isClosedBooking: boolean | null; bookingTimeUnitCode: string | null }
export interface HourlyUnit { unitStartTime: string; unitStartDateTime: string; unitBookingCount: number; unitStock: number; isUnitBusinessDay: boolean; isUnitSaleDay: boolean; isHoliday?: boolean }
interface RawOptionCategory { categoryId: string | number; name: string; options: { optionId: string | number; name: string; price: number | null; normalPrice: number | null; isSoldOut: boolean | null }[] | null }

type Fetcher = typeof fetch;
class NaverClient {
  private readonly cache = new Map<string, { expires: number; value: Promise<unknown> }>();
  constructor(private readonly fetcher: Fetcher) {}
  /** Cached, single-flight GraphQL call; failures are never cached. */
  query<T>(op: keyof typeof QUERIES, variables: Record<string, unknown>, ttl: number, signal?: AbortSignal, fresh = false): Promise<T> {
    const key = `${op}:${JSON.stringify(variables)}`, now = Date.now(), hit = this.cache.get(key);
    if (hit && hit.expires > now && !fresh) return hit.value as Promise<T>;
    const value = this.request<T>(op, variables, signal);
    this.cache.set(key, { expires: now + ttl, value });
    value.catch(() => { if (this.cache.get(key)?.value === value) this.cache.delete(key); });
    if (this.cache.size > 500) for (const [stale, entry] of this.cache) if (entry.expires <= now || this.cache.size > 400) this.cache.delete(stale);
    return value;
  }
  private async request<T>(op: keyof typeof QUERIES, variables: Record<string, unknown>, signal?: AbortSignal): Promise<T> {
    let response: Response;
    try {
      response = await this.fetcher(`${GRAPHQL}?opName=${op}`, {
        method: 'POST', redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
        headers: { 'content-type': 'application/json', accept: 'application/json', 'user-agent': USER_AGENT, referer: `${BOOKING_ORIGIN}/`, 'accept-language': 'ko-KR,ko;q=0.9' },
        body: JSON.stringify({ operationName: op, variables, query: QUERIES[op] }),
      });
    } catch { throw new FeatureError(502, '네이버 예약 서버에 연결하지 못했습니다. 잠시 후 다시 시도하세요.'); }
    if (response.status === 429) throw new FeatureError(429, '네이버가 요청을 제한했습니다. 몇 분 뒤 다시 시도하세요.');
    const body = await response.json().catch(() => null) as { data?: Record<string, unknown>; errors?: { message?: string }[] } | null;
    if (!response.ok || !body?.data || body.errors?.length) throw new FeatureError(502, `네이버 예약 응답 오류(${op}, HTTP ${response.status}): ${body?.errors?.[0]?.message?.slice(0, 200) ?? '데이터 없음'}`);
    return body.data[op === 'hourlySchedule' ? 'schedule' : op] as T;
  }
}

// ---- Target resolution --------------------------------------------------------------------------
export interface NaverTarget { businessId?: string; bizItemId?: string; businessTypeId?: number; placeId?: string; shortUrl?: string }
/** Extracts booking/place identifiers from a Naver booking, place, map or naver.me URL. */
export function parseNaverUrl(value: string): NaverTarget {
  let url: URL;
  try { url = new URL(value.trim()); } catch { throw new FeatureError(400, '네이버 예약·플레이스·지도 URL을 입력하세요.'); }
  if (!['https:', 'http:'].includes(url.protocol) || !NAVER_HOSTS.test(url.hostname)) throw new FeatureError(400, '네이버(naver.com, naver.me) 주소만 지원합니다.');
  if (url.hostname === 'naver.me') return { shortUrl: url.href };
  const booking = /\/booking\/(\d+)\/bizes\/(\d+)(?:\/items\/(\d+))?/.exec(url.pathname);
  if (booking) return { businessTypeId: Number(booking[1]), businessId: booking[2], bizItemId: booking[3] };
  const place = /\/place\/(\d{4,})/.exec(url.pathname) ?? /^\/[a-z]+\/(\d{4,})(?:\/|$)/.exec(url.pathname);
  if (place) return { placeId: place[1] };
  const query = url.searchParams.get('placeId') ?? url.searchParams.get('id');
  if (query && /^\d{4,}$/.test(query)) return { placeId: query };
  throw new FeatureError(400, '주소에서 네이버 예약 업체나 플레이스 ID를 찾지 못했습니다. 플레이스 상세 또는 예약 페이지 주소를 붙여 넣으세요.');
}

// ---- Pure mapping helpers -----------------------------------------------------------------------
const confirmationOf = (code: string | null | undefined): NaverConfirmation => code === 'CF01' ? 'instant' : code === 'CF02' ? 'request' : 'unknown';
const WEEKDAY_CODES: Record<string, string> = { SUN: '일', MON: '월', TUE: '화', WED: '수', THU: '목', FRI: '금', SAT: '토' };
/** "공휴일", "매주 화", "매월 2째 주 월" — falls back to Naver's raw codes for unknown rule shapes. */
function holidayLabel(rule: { holidayType: string; repetitionType: string; weekNumbers: number[] | null; weekdays: string[] | null }): string {
  if (rule.holidayType === 'PUBLIC') return '공휴일';
  const days = (rule.weekdays ?? []).map(day => WEEKDAY_CODES[day] ?? day).join('·');
  if (rule.repetitionType === 'WEEKLY' && days) return rule.weekNumbers?.length ? `매월 ${rule.weekNumbers.join('·')}째 주 ${days}` : `매주 ${days}`;
  return [rule.holidayType, rule.repetitionType, rule.weekdays?.join(','), rule.weekNumbers?.length ? `${rule.weekNumbers.join(',')}주차` : ''].filter(Boolean).join(' ');
}
export function paymentModeOf(item: Pick<RawItem, 'paymentSettingJson' | 'isOnsitePayment' | 'isNPayUsed'>, setting: { useImmediateChargingInPostPayment?: boolean | null } | null): { mode: NaverPaymentMode; label: string } {
  const payment = item.paymentSettingJson ?? {};
  const deposit = Number(payment.downPayment ?? 0);
  if (Number.isFinite(deposit) && deposit > 0) return { mode: 'deposit', label: `예약 시 예약금 ${deposit.toLocaleString('ko-KR')}원 결제 필요` };
  if (payment.paymentMoment === 'PRE') return { mode: 'prepay', label: '예약 시 선결제 필요' };
  if (payment.paymentMoment === 'POST' || payment.postPaymentEnabled) {
    if (setting?.useImmediateChargingInPostPayment) return { mode: 'post_charge', label: '예약 시 결제수단 등록·즉시 청구 단계가 있을 수 있음' };
    return { mode: 'onsite', label: '매장에서 이용 후 결제 (현장 결제 또는 네이버페이)' };
  }
  if (item.isOnsitePayment || item.isNPayUsed === false) return { mode: 'onsite', label: '현장 결제' };
  return { mode: 'unknown', label: '결제 방식 확인 필요' };
}
const bookingUrl = (typeId: number, businessId: string, bizItemId?: string) => `${BOOKING_ORIGIN}/booking/${typeId}/bizes/${businessId}${bizItemId ? `/items/${bizItemId}` : ''}`;
const squash = (value: string) => value.replace(/\s+/g, ' ').trim();
/** Whitespace-free form used for on-screen comparisons. */
const compact = (value: string) => value.replace(/\s+/g, '');

/** Open 30-minute units: business & sale day, not fully booked, in the future, and not a shop holiday. */
export function openUnits(units: HourlyUnit[], now: number, excludedDates: ReadonlySet<string> = new Set()): { date: string; time: string; epoch: number }[] {
  const open: { date: string; time: string; epoch: number }[] = [];
  for (const unit of units) {
    if (!unit.isUnitBusinessDay || !unit.isUnitSaleDay || !(unit.unitBookingCount < unit.unitStock)) continue;
    const match = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}):(\d{2})/.exec(unit.unitStartTime);
    if (!match) continue;
    const epoch = Date.parse(unit.unitStartDateTime) || wallToEpoch({ y: Number(match[1]!.slice(0, 4)), m: Number(match[1]!.slice(5, 7)), d: Number(match[1]!.slice(8, 10)), h: Number(match[2]), mi: Number(match[3]), s: 0 }, ZONE);
    if (epoch <= now || excludedDates.has(match[1]!)) continue;
    open.push({ date: match[1]!, time: `${match[2]}:${match[3]}`, epoch });
  }
  return open.sort((a, b) => a.epoch - b.epoch);
}

export interface OpenSlot { bizItemId: string; name: string; date: string; time: string; epoch: number }
export interface PlanOptions { durationMinutes: number; preferredTime?: string; limit?: number; weekdays?: number[]; earliest?: string; latest?: string }
export interface PlanCandidate { start: string; date: string; weekday: string; time: string; items: { bizItemId: string; name: string }[]; calendarFreeUntil: string | null }
/** Filters open slots by constraints and (when given) free calendar time covering the whole duration, then ranks start times. */
export function planCandidates(slots: OpenSlot[], free: Interval[] | null, options: PlanOptions): PlanCandidate[] {
  const duration = options.durationMinutes * 60_000, earliest = options.earliest ? parseClock(options.earliest) : null, latest = options.latest ? parseClock(options.latest) : null;
  const preferred = options.preferredTime ? parseClock(options.preferredTime) : null;
  const byStart = new Map<number, PlanCandidate & { epoch: number; minutes: number }>();
  for (const slot of slots) {
    const wall = zoneWall(slot.epoch, ZONE), minutes = wall.h * 60 + wall.mi;
    if (options.weekdays && !options.weekdays.includes(new Date(Date.UTC(wall.y, wall.m - 1, wall.d)).getUTCDay())) continue;
    if ((earliest !== null && minutes < earliest) || (latest !== null && minutes > latest)) continue;
    let freeUntil: number | null = null;
    if (free) {
      const window = free.find(item => item.start <= slot.epoch && item.end >= slot.epoch + duration);
      if (!window) continue;
      freeUntil = window.end;
    }
    let candidate = byStart.get(slot.epoch);
    if (!candidate) {
      candidate = { start: localIso(slot.epoch), date: slot.date, weekday: koreanWeekday(wall), time: slot.time, items: [], calendarFreeUntil: freeUntil === null ? null : localIso(freeUntil), epoch: slot.epoch, minutes };
      byStart.set(slot.epoch, candidate);
    }
    if (!candidate.items.some(item => item.bizItemId === slot.bizItemId)) candidate.items.push({ bizItemId: slot.bizItemId, name: slot.name });
  }
  const ranked = [...byStart.values()].sort((a, b) => preferred === null ? a.epoch - b.epoch : a.date.localeCompare(b.date) || Math.abs(a.minutes - preferred) - Math.abs(b.minutes - preferred) || a.epoch - b.epoch);
  // Spread suggestions across days: at most three start times per day.
  const limit = Math.max(1, Math.min(50, options.limit ?? 10)), perDay = new Map<string, number>(), result: PlanCandidate[] = [];
  for (const { epoch: _epoch, minutes: _minutes, ...candidate } of ranked) {
    if ((perDay.get(candidate.date) ?? 0) >= 3) continue;
    perDay.set(candidate.date, (perDay.get(candidate.date) ?? 0) + 1);
    result.push(candidate);
    if (result.length >= limit) break;
  }
  return result;
}

// ---- Browser flows ------------------------------------------------------------------------------
export interface ScreenButton { text: string; disabled: boolean; className: string }
export interface ScreenSnapshot { url: string; text: string; buttons: ScreenButton[]; passwordField: boolean; keypad: boolean; frames: string[] }
export type BlockerKind = 'login' | 'captcha' | 'verification' | 'payment_pin' | 'payment';
export interface Blocker { kind: BlockerKind; step: string; message: string }
const BLOCKER_MESSAGES: Record<BlockerKind, { step: string; message: string }> = {
  payment_pin: { step: '결제 비밀번호는 실시간 화면에서 직접 입력', message: '결제 비밀번호(PIN) 입력 화면입니다. 봇은 결제 비밀번호·PIN을 입력하거나 받지 않습니다. 봇의 컴퓨터 화면에서 "직접 제어"를 누르고 직접 입력하세요.' },
  captcha: { step: '자동입력 방지 확인', message: '자동입력 방지(보안문자) 확인이 나타났습니다. 봇은 이를 우회하지 않습니다. 봇의 컴퓨터 화면에서 "직접 제어"로 직접 확인한 뒤 다시 요청하세요.' },
  login: { step: '네이버 로그인', message: '네이버 로그인이 필요합니다. 봇의 컴퓨터 화면에서 "직접 제어"를 누르고 네이버에 직접 로그인한 뒤 제어를 해제하고 다시 요청하세요. 봇은 로그인 비밀번호를 입력하거나 저장하지 않습니다.' },
  verification: { step: '추가 인증', message: '추가 인증(본인 확인·휴대폰 인증·새 기기 확인)이 필요합니다. 봇의 컴퓨터 화면에서 "직접 제어"로 직접 완료한 뒤 다시 요청하세요.' },
  payment: { step: '결제는 실시간 화면에서 직접 진행', message: '이 예약은 예약 시점에 결제(선결제·예약금·결제수단 등록)가 필요합니다. 봇은 결제를 진행하지 않습니다. 봇의 컴퓨터 화면에서 "직접 제어"로 내용을 확인하고 직접 결제하세요.' },
};
const blocker = (kind: BlockerKind): Blocker => ({ kind, ...BLOCKER_MESSAGES[kind] });
/** Screens the bot must never act on. Order matters: payment secrets win over everything else. */
export function classifyScreen(screen: ScreenSnapshot): Blocker | null {
  let host = '';
  try { host = new URL(screen.url).hostname; } catch { /* about:blank and friends */ }
  const text = screen.text;
  const frameHosts = screen.frames.map(frame => { try { return new URL(frame).hostname; } catch { return ''; } });
  if (screen.keypad || /(^|\.)pay\.naver\.com$/.test(host) || frameHosts.some(item => /(^|\.)pay\.naver\.com$/.test(item)) || /결제\s*비밀번호|비밀번호\s*6\s*자리|간편\s*결제\s*비밀번호|PIN\s*번호/i.test(text)) return blocker('payment_pin');
  if (/자동\s*입력\s*방지|보안\s*문자|캡차|captcha|로봇이\s*아닙니다|실제\s*사용자/i.test(text) || screen.frames.some(frame => /captcha/i.test(frame))) return blocker('captcha');
  if (host === 'nid.naver.com' || screen.passwordField) return blocker('login');
  if (/추가\s*인증|2단계\s*인증|본인\s*인증\s*하러\s*가기|휴대폰\s*인증을\s*(다시\s*)?진행|인증\s*번호를?\s*입력|새로운\s*(기기|환경)/.test(text)) return blocker('verification');
  return null;
}

export interface ReservePlan {
  url: string; businessName: string; serviceName: string; itemName: string; date: string; time: string;
  menus: { category: string; name: string }[]; note?: string; paymentMode: NaverPaymentMode; paymentLabel: string; confirmation: NaverConfirmation;
}
const twelveHour = (time: string) => { const [h, m] = time.split(':').map(Number) as [number, number]; return { half: h < 12 ? '오전' : '오후', h12: h % 12 || 12, m: String(m).padStart(2, '0'), h, hh: String(h).padStart(2, '0') }; };
/** The exact label the item page shows for a preselected slot, e.g. "10. 29. (목) 오전 11:00" (whitespace-free). */
export function itemPageLabel(date: string, time: string): string {
  const [y, m, d] = date.split('-').map(Number) as [number, number, number], t = twelveHour(time);
  return compact(`${m}. ${d}. (${koreanWeekday({ y, m, d })}) ${t.half} ${t.h12}:${t.m}`);
}
/** Differences between the confirmation screen and the approved request (shop, designer/item, date, time, menus, party size). */
export function verifyRequestScreen(text: string, plan: Pick<ReservePlan, 'businessName' | 'serviceName' | 'itemName' | 'date' | 'time' | 'menus'>): string[] {
  const screen = compact(text), mismatches: string[] = [];
  const [y, m, d] = plan.date.split('-') as [string, string, string], t = twelveHour(plan.time);
  if (!screen.includes(compact(plan.serviceName)) && !screen.includes(compact(plan.businessName))) mismatches.push(`업체명(${plan.serviceName})이 화면에 없습니다.`);
  if (!screen.includes(compact(plan.itemName))) mismatches.push(`디자이너·상품(${plan.itemName})이 화면에 없습니다.`);
  const dates = [`${Number(m)}.${Number(d)}.`, `${y}.${m}.${d}`, `${Number(m)}월${Number(d)}일`, `${y}-${m}-${d}`, `${m}.${d}`];
  if (!dates.some(item => screen.includes(item))) mismatches.push(`날짜(${plan.date})가 화면에 없습니다.`);
  if (!screen.includes(`${t.half}${t.h12}:${t.m}`) && !screen.includes(`${t.hh}:${t.m}`) && !(t.h >= 12 && screen.includes(`${t.h}:${t.m}`))) mismatches.push(`시간(${plan.time})이 화면에 없습니다.`);
  for (const menu of plan.menus) if (!screen.includes(compact(menu.name))) mismatches.push(`메뉴(${menu.name})가 화면에 없습니다.`);
  const people = /인원\s*(\d+)\s*명/.exec(text);
  if (people && Number(people[1]) !== 1) mismatches.push(`인원이 ${people[1]}명으로 표시됩니다(요청 1명).`);
  return mismatches;
}
const SUBMIT = /^(동의하고\s*)?(예약\s*(신청\s*)?|신청\s*)하기$/;
const submitButton = (screen: ScreenSnapshot) => screen.buttons.filter(button => !/\btab\b/.test(button.className) && (SUBMIT.test(button.text) || /^(동의하고\s*)?(예약금\s*)?결제하기$/.test(button.text))).at(-1);
/** Personal data (phone numbers, e-mail) is masked before screen text reaches the model. */
const excerpt = (text: string, max = 1200) => squash(text).replace(/\b0\d{1,2}[-\s.]?\d{3,4}[-\s.]?\d{4}\b/g, '***-****-****').replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, '***@***').slice(0, max);

export interface BookingDriver {
  goto(url: string): Promise<void>;
  snapshot(): Promise<ScreenSnapshot>;
  /** Clicks the last visible, enabled button whose whitespace-normalized text equals `text`. */
  click(text: string): Promise<boolean>;
  selectMenu(category: string, name: string): Promise<boolean>;
  /** Sets the request-note textarea only (never inputs). */
  fillNote(note: string): Promise<boolean>;
  chooseLabel(text: string): Promise<boolean>;
  bookingLinks(): Promise<{ bookingId: string; text: string }[]>;
  /** Waits until the URL differs from `previousUrl` (or `ms` passes), then for the network to settle. */
  settle(previousUrl: string | null, ms: number): Promise<void>;
  loggedIn(): Promise<boolean>;
}

export type FlowStatus = 'reserved' | 'requested' | 'cancelled' | 'dry_run' | 'needs_human' | 'aborted' | 'ok';
export interface FlowOutcome { status: FlowStatus; message: string; step?: string; url?: string; screen?: string; wouldClick?: string; mismatches?: string[]; reservationNumber?: string | null; bookingId?: string | null; noteFilled?: boolean; bookings?: { bookingId: string; text: string }[] }
const safeUrl = (value: string) => { try { const url = new URL(value); return `${url.origin}${url.pathname}`; } catch { return ''; } };
const humanOutcome = (found: Blocker, screen: ScreenSnapshot): FlowOutcome => ({ status: 'needs_human', step: found.step, message: found.message, url: safeUrl(screen.url) });
const aborted = (step: string, message: string, screen?: ScreenSnapshot, extra: Partial<FlowOutcome> = {}): FlowOutcome => ({ status: 'aborted', step, message, ...(screen ? { url: safeUrl(screen.url), screen: excerpt(screen.text) } : {}), ...extra });

/**
 * Reservation through the logged-in booking site. Every screen is classified first; the final click happens
 * only on an on-site-payment confirmation screen whose details were re-read and matched immediately before it.
 */
export async function reserveFlow(driver: BookingDriver, plan: ReservePlan, options: { dryRun: boolean; signal: AbortSignal }): Promise<FlowOutcome> {
  const guard = () => { if (options.signal.aborted) throw new FeatureError(409, '예약 작업이 취소되었습니다.'); };
  await driver.goto(plan.url); guard();
  let screen = await driver.snapshot();
  let found = classifyScreen(screen);
  if (found) return humanOutcome(found, screen);
  if (!compact(screen.text).includes(itemPageLabel(plan.date, plan.time))) return aborted('date_time', `요청한 ${plan.date} ${plan.time} 시간이 예약 화면에서 선택되지 않았습니다. 이미 마감되었을 수 있습니다. naver_booking_slots로 다시 확인하세요.`, screen);
  if (!compact(screen.text).includes(compact(plan.itemName))) return aborted('item', `예약 화면에 ${plan.itemName}이(가) 표시되지 않습니다.`, screen);
  for (const menu of plan.menus) {
    guard();
    if (!await driver.selectMenu(menu.category, menu.name)) return aborted('menu', `메뉴 "${menu.name}"을(를) 선택하지 못했습니다.`, await driver.snapshot());
  }
  screen = await driver.snapshot();
  found = classifyScreen(screen);
  if (found) return humanOutcome(found, screen);
  const next = screen.buttons.find(button => /^다음\s*단계$/.test(button.text));
  if (!next || next.disabled) return aborted('next', '"다음단계" 버튼이 비활성화되어 있습니다. 필수 선택(메뉴 등)을 확인하세요.', screen);
  guard();
  const itemUrl = screen.url;
  await driver.click(next.text);
  await driver.settle(itemUrl, 15_000); guard();
  screen = await driver.snapshot();
  found = classifyScreen(screen);
  if (found) return humanOutcome(found, screen);
  if (!/\/request\/?$/.test(new URL(screen.url).pathname)) return aborted('request_page', '예약 확인(신청서) 화면으로 이동하지 못했습니다.', screen);

  const review = async (): Promise<FlowOutcome | ScreenButton> => {
    screen = await driver.snapshot();
    found = classifyScreen(screen);
    if (found) return humanOutcome(found, screen);
    const mismatches = verifyRequestScreen(screen.text, plan);
    if (mismatches.length) return aborted('verify', '확인 화면의 예약 내용이 요청과 다릅니다. 예약하지 않았습니다.', screen, { mismatches });
    const submit = submitButton(screen);
    const payment = plan.paymentMode !== 'onsite' || (submit && /결제/.test(submit.text)) || /예약금\s*[\d,]+\s*원/.test(screen.text);
    if (payment) return humanOutcome(blocker('payment'), screen);
    if (!submit) return aborted('submit', '예약 확정 버튼을 찾지 못했습니다.', screen, { mismatches: screen.buttons.slice(-12).map(button => `버튼: ${button.text}`) });
    if (submit.disabled) return { status: 'needs_human', step: '필수 입력·동의 확인', message: '확인 화면에 필수 입력이나 동의 항목이 남아 있어 예약 버튼이 비활성화되어 있습니다. 봇의 컴퓨터 화면에서 "직접 제어"로 확인하세요.', url: safeUrl(screen.url), screen: excerpt(screen.text) };
    return submit;
  };
  let checked = await review();
  if (!('className' in checked)) return checked;
  let noteFilled = false;
  if (plan.note) {
    noteFilled = await driver.fillNote(plan.note);
    // Re-read right before the final click: the note must not have changed anything else on screen.
    checked = await review();
    if (!('className' in checked)) return { ...checked, noteFilled };
  }
  const summary = excerpt(screen.text, 1600);
  if (options.dryRun) return { status: 'dry_run', step: 'final_click', message: `여기서 멈췄습니다. 실제 예약 시 "${checked.text}" 버튼을 누릅니다.`, wouldClick: checked.text, url: safeUrl(screen.url), screen: summary, noteFilled };
  guard();
  const requestUrl = screen.url;
  if (!await driver.click(checked.text)) return aborted('submit', '예약 버튼을 누르지 못했습니다.', screen);
  for (let attempt = 0; attempt < 20; attempt++) {
    await driver.settle(attempt === 0 ? requestUrl : null, 1000);
    screen = await driver.snapshot();
    found = classifyScreen(screen);
    if (found) return { ...humanOutcome(found, screen), message: `예약 버튼을 누른 뒤 ${found.message}` };
    const bookingId = /\/my\/bookings\/(\d+)/.exec(screen.url)?.[1] ?? null;
    const number = /예약\s*번호\s*[:：]?\s*(\d{6,})/.exec(screen.text)?.[1] ?? bookingId;
    if (bookingId || /예약(이)?\s*(완료|확정|신청)\s*(되었|됐|완료)|예약\s*완료/.test(screen.text)) {
      return { status: plan.confirmation === 'request' ? 'requested' : 'reserved', message: plan.confirmation === 'request' ? '예약을 신청했습니다. 업체 확인 후 확정됩니다.' : '예약이 완료되었습니다.', reservationNumber: number, bookingId, url: safeUrl(screen.url), screen: excerpt(screen.text, 800), noteFilled };
    }
  }
  return aborted('confirmation', '예약 버튼을 누른 뒤 완료 화면을 확인하지 못했습니다. 중복 예약을 피하려면 다시 시도하기 전에 naver_booking_my_reservations로 확인하세요.', screen, { noteFilled });
}

export async function myReservationsFlow(driver: BookingDriver): Promise<FlowOutcome> {
  await driver.goto(`${BOOKING_ORIGIN}/my/bookings?lang=ko`);
  const screen = await driver.snapshot();
  const found = classifyScreen(screen);
  if (found) return humanOutcome(found, screen);
  const bookings = (await driver.bookingLinks()).map(item => ({ bookingId: item.bookingId, text: excerpt(item.text, 300) }));
  return { status: 'ok', message: bookings.length ? `${bookings.length}건의 예약 링크를 찾았습니다.` : '예약 목록에서 예약 링크를 찾지 못했습니다. 화면 내용을 확인하세요.', bookings, url: safeUrl(screen.url), screen: bookings.length ? undefined : excerpt(screen.text, 2000) };
}

export interface CancelPlan { bookingId: string; shopName: string; date: string; time?: string; reason?: string }
export async function cancelFlow(driver: BookingDriver, plan: CancelPlan, options: { dryRun: boolean; signal: AbortSignal }): Promise<FlowOutcome> {
  const guard = () => { if (options.signal.aborted) throw new FeatureError(409, '취소 작업이 취소되었습니다.'); };
  const verify = (screen: ScreenSnapshot) => {
    const text = compact(screen.text), [y, m, d] = plan.date.split('-') as [string, string, string], problems: string[] = [];
    if (!text.includes(compact(plan.shopName))) problems.push(`업체명(${plan.shopName})이 화면에 없습니다.`);
    if (![`${Number(m)}.${Number(d)}.`, `${y}.${m}.${d}`, `${Number(m)}월${Number(d)}일`, `${m}.${d}`].some(item => text.includes(item))) problems.push(`날짜(${plan.date})가 화면에 없습니다.`);
    if (plan.time) { const t = twelveHour(plan.time); if (!text.includes(`${t.half}${t.h12}:${t.m}`) && !text.includes(`${t.hh}:${t.m}`)) problems.push(`시간(${plan.time})이 화면에 없습니다.`); }
    return problems;
  };
  await driver.goto(`${BOOKING_ORIGIN}/my/bookings/${plan.bookingId}?lang=ko`); guard();
  let screen = await driver.snapshot();
  let found = classifyScreen(screen);
  if (found) return humanOutcome(found, screen);
  let problems = verify(screen);
  if (problems.length) return aborted('verify', '예약 상세 화면이 요청한 예약과 다릅니다. 취소하지 않았습니다.', screen, { mismatches: problems });
  const opener = screen.buttons.filter(button => !button.disabled && /^(예약\s*)?취소(하기)?$/.test(button.text)).at(-1);
  if (!opener) return aborted('not_cancellable', '이 예약에서 취소 버튼을 찾지 못했습니다(이미 취소되었거나 취소 불가 시간일 수 있음).', screen);
  if (options.dryRun) return { status: 'dry_run', step: 'cancel_click', message: `여기서 멈췄습니다. 실제 취소 시 "${opener.text}" 버튼을 누른 뒤 확인 단계를 진행합니다.`, wouldClick: opener.text, url: safeUrl(screen.url), screen: excerpt(screen.text, 1200) };
  guard();
  const detailUrl = screen.url;
  await driver.click(opener.text);
  await driver.settle(detailUrl, 2500); guard();
  screen = await driver.snapshot();
  found = classifyScreen(screen);
  if (found) return humanOutcome(found, screen);
  if (plan.reason && /취소\s*사유/.test(screen.text)) await driver.chooseLabel(plan.reason);
  screen = await driver.snapshot();
  problems = /\/my\/bookings\//.test(screen.url) && screen.url.includes(plan.bookingId) ? [] : verify(screen);
  if (problems.length) return aborted('verify_confirm', '취소 확인 단계의 내용이 요청한 예약과 다릅니다. 취소를 확정하지 않았습니다.', screen, { mismatches: problems });
  const confirm = screen.buttons.filter(button => /^((예약\s*)?취소(하기|\s*요청|\s*확인)?|확인|네)$/.test(button.text)).at(-1);
  if (!confirm) {
    if (/취소\s*(완료|되었|됨)/.test(screen.text)) return { status: 'cancelled', message: '예약이 취소되었습니다.', bookingId: plan.bookingId, url: safeUrl(screen.url), screen: excerpt(screen.text, 600) };
    return aborted('confirm', '취소 확인 버튼을 찾지 못했습니다.', screen);
  }
  if (confirm.disabled) return { status: 'needs_human', step: '취소 사유 선택', message: '취소 사유 등 필수 선택이 남아 있습니다. 봇의 컴퓨터 화면에서 "직접 제어"로 마무리하세요.', url: safeUrl(screen.url), screen: excerpt(screen.text) };
  guard();
  await driver.click(confirm.text);
  for (let attempt = 0; attempt < 10; attempt++) {
    await driver.settle(null, 1000);
    screen = await driver.snapshot();
    found = classifyScreen(screen);
    if (found) return humanOutcome(found, screen);
    if (/취소\s*(완료|되었|됨|된\s*예약)|예약\s*취소됨/.test(screen.text)) return { status: 'cancelled', message: '예약이 취소되었습니다.', bookingId: plan.bookingId, url: safeUrl(screen.url), screen: excerpt(screen.text, 600) };
  }
  return aborted('confirmation', '취소 완료 화면을 확인하지 못했습니다. naver_booking_my_reservations로 상태를 확인하세요.', screen);
}

// Page scripts are plain strings so the bundler cannot inject helpers into code that runs inside Chromium.
const PAGE = {
  snapshot: `(() => {
    const visible = element => { const box = element.getBoundingClientRect(); const style = getComputedStyle(element); return box.width > 0 && box.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'; };
    return {
      url: location.href,
      text: (document.body && document.body.innerText || '').slice(0, 30000),
      buttons: [...document.querySelectorAll('button, a[role="button"], input[type="submit"]')].filter(visible).slice(0, 300).map(element => ({
        text: (element.innerText || element.value || '').replace(/\\s+/g, ' ').trim().slice(0, 80),
        disabled: !!element.disabled || element.getAttribute('aria-disabled') === 'true' || /(^|[\\s_-])disabled/i.test(String(element.className)),
        className: String(element.className).slice(0, 160),
      })),
      passwordField: [...document.querySelectorAll('input[type="password"]')].some(visible),
      keypad: !!document.querySelector('[class*="keypad" i], [id*="keypad" i], [aria-label*="키패드"], [class*="securekey" i]'),
    };
  })()`,
  click: (text: string) => `(() => {
    const wanted = ${JSON.stringify(text)};
    const visible = element => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0; };
    const matches = [...document.querySelectorAll('button, a[role="button"], input[type="submit"]')].filter(element => visible(element) && !element.disabled && (element.innerText || element.value || '').replace(/\\s+/g, ' ').trim() === wanted);
    const target = matches[matches.length - 1];
    if (!target) return false;
    target.scrollIntoView({ block: 'center' }); target.click(); return true;
  })()`,
  menu: (category: string, name: string) => `(async () => {
    const category = ${JSON.stringify(category)}, name = ${JSON.stringify(name)};
    const norm = value => (value || '').replace(/\\s+/g, '');
    const find = () => [...document.querySelectorAll('li.option_item')].find(item => norm(item.querySelector('.title') && item.querySelector('.title').textContent) === norm(name));
    let item = find();
    if (!item) {
      const tab = [...document.querySelectorAll('button.category_item')].find(button => norm(button.textContent) === norm(category));
      if (tab) { tab.click(); await new Promise(resolve => setTimeout(resolve, 600)); }
      item = find();
    }
    if (!item) return false;
    const input = item.querySelector('input');
    if (input && input.checked) return true;
    (item.querySelector('label') || item).click();
    await new Promise(resolve => setTimeout(resolve, 400));
    return !input || input.checked;
  })()`,
  note: (note: string) => `(() => {
    const areas = [...document.querySelectorAll('textarea')].filter(element => { const box = element.getBoundingClientRect(); return box.width > 0 && box.height > 0 && !element.disabled && !element.readOnly; });
    const target = areas.find(element => /요청/.test((element.placeholder || '') + (element.getAttribute('aria-label') || '') + (element.closest('section, div') && element.closest('section, div').innerText || '').slice(0, 200))) || (areas.length === 1 ? areas[0] : null);
    if (!target) return false;
    target.focus();
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(target, ${JSON.stringify(note)});
    target.dispatchEvent(new Event('input', { bubbles: true })); target.dispatchEvent(new Event('change', { bubbles: true })); target.blur();
    return true;
  })()`,
  label: (text: string) => `(() => {
    const wanted = ${JSON.stringify(text)}.replace(/\\s+/g, '');
    const label = [...document.querySelectorAll('label')].find(element => (element.innerText || '').replace(/\\s+/g, '').includes(wanted));
    if (!label) return false; label.click(); return true;
  })()`,
  bookings: `(() => {
    const seen = new Set(), result = [];
    for (const link of document.querySelectorAll('a[href*="/my/bookings/"]')) {
      const match = /\\/my\\/bookings\\/(\\d+)/.exec(link.getAttribute('href') || '');
      if (!match || seen.has(match[1])) continue;
      seen.add(match[1]);
      const card = link.closest('li, article, section') || link;
      result.push({ bookingId: match[1], text: (card.innerText || '').slice(0, 600) });
      if (result.length >= 30) break;
    }
    return result;
  })()`,
};

/** Driver over the bot's computer tab. Only the request-note textarea is ever written; never inputs. */
export function puppeteerDriver(page: Page): BookingDriver {
  return {
    async goto(url) {
      if (!/^https:\/\/m\.booking\.naver\.com\//.test(url)) throw new FeatureError(400, '네이버 예약 주소만 열 수 있습니다.');
      await page.goto(url, { waitUntil: 'networkidle2', timeout: 30_000 }).catch(async () => { await page.waitForNetworkIdle({ idleTime: 500, timeout: 5000 }).catch(() => undefined); });
    },
    async snapshot() {
      const data = await page.evaluate(PAGE.snapshot) as Omit<ScreenSnapshot, 'frames'>;
      return { ...data, frames: page.frames().map(frame => frame.url()).filter(url => url && url !== 'about:blank') };
    },
    async click(text) { return await page.evaluate(PAGE.click(text)) as boolean; },
    async selectMenu(category, name) { return await page.evaluate(PAGE.menu(category, name)) as boolean; },
    async fillNote(note) { return await page.evaluate(PAGE.note(note)) as boolean; },
    async chooseLabel(text) { return await page.evaluate(PAGE.label(text)) as boolean; },
    async bookingLinks() { return await page.evaluate(PAGE.bookings) as { bookingId: string; text: string }[]; },
    async settle(previousUrl, ms) {
      const deadline = Date.now() + ms;
      if (previousUrl) while (Date.now() < deadline && page.url() === previousUrl) await delay(250);
      else await delay(Math.min(ms, 1000));
      await page.waitForNetworkIdle({ idleTime: 400, timeout: Math.max(1000, deadline - Date.now()) }).catch(() => undefined);
    },
    async loggedIn() { return (await page.cookies('https://nid.naver.com', BOOKING_ORIGIN)).some(cookie => cookie.name === 'NID_AUT'); },
  };
}

// ---- Service ------------------------------------------------------------------------------------
export type DriverRunner = <T>(sessionId: string, signal: AbortSignal, work: (driver: BookingDriver) => Promise<T>) => Promise<T>;
export interface NaverBookingOptions { vault?: SecretStorage; fetch?: Fetcher; browser?: DriverRunner; autoPoll?: boolean; now?: () => number }
interface WatchData { businessId: string; businessName: string; bizItemIds: string[]; itemNames: string[]; window: { from?: string; to?: string; days?: number }; constraints: NaverWatchConstraints; mode: 'notify' | 'ask'; intervalMinutes: number }
interface WatchRow { id: string; session_id: string; data: string; enabled: number; next_check_at: number; failures: number; last_checked_at: number | null; last_error: string | null; last_match_count: number | null; seen: string; created_at: number }
interface FeedRow { id: string; session_id: string; label: string; host: string; created_at: number; last_fetched_at: number | null; last_error: string | null; event_count: number | null }

const text = (value: unknown): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const str = (value: unknown, label: string, max = 200): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) throw new FeatureError(400, `${label}이(가) 필요합니다.`);
  return value.trim();
};
const digits = (value: unknown, label: string): string => {
  const raw = typeof value === 'number' ? String(value) : value;
  if (typeof raw !== 'string' || !/^\d{1,20}$/.test(raw.trim())) throw new FeatureError(400, `${label}은(는) 숫자 ID여야 합니다.`);
  return raw.trim();
};
const optionalList = (value: unknown, label: string): string[] | undefined => {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > 50) throw new FeatureError(400, `${label}은(는) 최대 50개 배열이어야 합니다.`);
  return value.map(item => digits(item, label));
};
const todayKst = (now: number) => dateKey(zoneWall(now, ZONE));
const shiftDate = (date: string, days: number) => dateKey(zoneWall(parseWhen(date, ZONE) + days * 86_400_000 + 3_600_000, ZONE));
const isDate = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
function workingHoursOf(value: unknown): WorkingHours | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) throw new FeatureError(400, 'workingHours는 { start, end, days? } 객체여야 합니다.');
  const item = value as Record<string, unknown>;
  const hours: WorkingHours = { start: typeof item.start === 'string' ? item.start : '09:00', end: typeof item.end === 'string' ? item.end : '21:00' };
  try { parseClock(hours.start); parseClock(hours.end); } catch (error) { throw new FeatureError(400, (error as Error).message); }
  if (item.days !== undefined) {
    if (!Array.isArray(item.days) || !item.days.every(day => Number.isInteger(day) && Number(day) >= 0 && Number(day) <= 6)) throw new FeatureError(400, 'workingHours.days는 0(일)–6(토) 정수 배열이어야 합니다.');
    hours.days = item.days as number[];
  }
  return hours;
}
function weekdaysOf(value: unknown): number[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || !value.every(day => Number.isInteger(day) && Number(day) >= 0 && Number(day) <= 6)) throw new FeatureError(400, 'weekdays는 0(일)–6(토) 정수 배열이어야 합니다.');
  return value as number[];
}
const clockOf = (value: unknown, label: string): string | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') throw new FeatureError(400, `${label}은(는) HH:MM이어야 합니다.`);
  try { parseClock(value); } catch { throw new FeatureError(400, `${label}은(는) HH:MM이어야 합니다.`); }
  return value;
};

export function installNaverBooking(context: FeatureContext, options: NaverBookingOptions = {}): FeatureService & { pollNow(watchId?: string): Promise<void> } {
  const { app, store } = context;
  const db = store.db;
  const vault = options.vault ?? platformSecrets(store.root);
  const client = new NaverClient(options.fetch ?? fetch);
  const fetcher = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const browser: DriverRunner = options.browser ?? ((sessionId, signal, work) => withComputerPage(context, sessionId, signal, page => work(puppeteerDriver(page))));
  const autoPoll = options.autoPoll ?? true;
  const lifetime = new AbortController();
  const feedCache = new Map<string, { expires: number; text: Promise<string> }>();
  const pendingHuman = new Map<string, { step: string; message: string; at: string }>();
  let closed = false, chain: Promise<void> = Promise.resolve(), timerBusy = false;
  db.exec(`CREATE TABLE IF NOT EXISTS naver_booking_calendars (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, label TEXT NOT NULL, host TEXT NOT NULL, created_at INTEGER NOT NULL, last_fetched_at INTEGER, last_error TEXT, event_count INTEGER);
    CREATE TABLE IF NOT EXISTS naver_booking_watches (id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, data TEXT NOT NULL, enabled INTEGER NOT NULL, next_check_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0, last_checked_at INTEGER, last_error TEXT, last_match_count INTEGER, seen TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS naver_booking_watches_due ON naver_booking_watches(enabled, next_check_at);`);
  const iso = (value: number | null) => value === null ? null : new Date(value).toISOString();

  // -- Naver data --
  async function resolveTarget(input: Record<string, unknown>, signal?: AbortSignal): Promise<{ businessId: string; bizItemId?: string }> {
    let target: NaverTarget = {};
    if (input.businessId !== undefined) target.businessId = digits(input.businessId, 'businessId');
    else if (input.placeId !== undefined) target.placeId = digits(input.placeId, 'placeId');
    else if (input.url !== undefined) target = parseNaverUrl(str(input.url, 'URL', 2000));
    else throw new FeatureError(400, 'url, placeId, businessId 중 하나가 필요합니다.');
    for (let hop = 0; target.shortUrl && hop < 3; hop++) {
      const response = await fetcher(target.shortUrl, { redirect: 'manual', signal: AbortSignal.any([signal ?? lifetime.signal, AbortSignal.timeout(10_000)]), headers: { 'user-agent': USER_AGENT } }).catch(() => null);
      const location = response?.headers.get('location');
      if (!location) throw new FeatureError(400, 'naver.me 짧은 주소를 풀지 못했습니다. 브라우저에서 연 실제 주소를 붙여 넣으세요.');
      target = parseNaverUrl(new URL(location, target.shortUrl).href);
    }
    if (!target.businessId && target.placeId) {
      const response = await fetcher(`https://m.place.naver.com/place/${target.placeId}/home`, { signal: AbortSignal.any([signal ?? lifetime.signal, AbortSignal.timeout(15_000)]), headers: { 'user-agent': USER_AGENT, 'accept-language': 'ko-KR' } }).catch(() => null);
      if (!response?.ok || !NAVER_HOSTS.test(new URL(response.url || 'https://m.place.naver.com').hostname)) throw new FeatureError(502, '네이버 플레이스 정보를 불러오지 못했습니다.');
      const html = (await response.text()).slice(0, 3_000_000).replace(/\\u002F/gi, '/');
      const id = /"bookingBusinessId":"?(\d+)/.exec(html)?.[1] ?? /booking\.naver\.com\/booking\/\d+\/bizes\/(\d+)/.exec(html)?.[1];
      if (!id) throw new FeatureError(404, '이 플레이스에는 네이버 예약이 연결되어 있지 않습니다.');
      target.businessId = id;
    }
    if (!target.businessId) throw new FeatureError(400, '네이버 예약 업체를 찾지 못했습니다.');
    const bizItemId = input.bizItemId !== undefined ? digits(input.bizItemId, 'bizItemId') : target.bizItemId;
    return { businessId: target.businessId, ...(bizItemId ? { bizItemId } : {}) };
  }
  async function businessData(businessId: string, signal?: AbortSignal) {
    const [business, items, payment] = await Promise.all([
      client.query<RawBusiness | null>('business', { input: { businessId, lang: 'ko', projections: 'RESOURCE' } }, TTL.business, signal),
      client.query<RawItem[] | null>('bizItems', { input: { businessId, lang: 'ko', projections: 'RESOURCE,MIN_MAX_PRICE' } }, TTL.business, signal),
      client.query<{ useImmediateChargingInPostPayment?: boolean | null } | null>('businessPaymentSetting', { input: { businessId } }, TTL.business, signal).catch(() => null),
    ]);
    if (!business || business.isDeleted) throw new FeatureError(404, '네이버 예약 업체를 찾을 수 없습니다.');
    // Holiday rules are per item (e.g. one designer is off every Tuesday) and require the bizItemId.
    const rules = await Promise.all((items ?? []).map(item => client.query<{ holidayType: string; repetitionType: string; weekNumbers: number[] | null; weekdays: string[] | null }[] | null>('holidaySchedules', { holidayScheduleParams: { businessId, bizItemId: String(item.bizItemId) } }, TTL.business, signal).catch(() => null)));
    const typeId = Number(business.businessTypeId) || 13;
    const info: NaverBusiness = {
      businessId, businessTypeId: typeId, placeId: business.placeId ? String(business.placeId) : null, name: squash(business.serviceName || business.name),
      address: squash(business.addressJson?.roadAddr || business.addressJson?.address || business.addressJson?.jibun || ''), phone: business.phoneInformationJson?.reprPhone || null,
      confirmation: confirmationOf(business.bookingConfirmCode), bookingUrl: bookingUrl(typeId, businessId),
    };
    const publicHolidayItems = new Set<string>();
    const mapped: NaverBookingItem[] = (items ?? []).map((item, index) => {
      const mode = paymentModeOf(item, payment), itemRules = rules[index] ?? [];
      if (itemRules.some(rule => rule.holidayType === 'PUBLIC')) publicHolidayItems.add(String(item.bizItemId));
      return {
        bizItemId: String(item.bizItemId), name: squash(item.name), desc: squash(item.desc ?? '').slice(0, 160), type: item.bizItemType,
        price: { min: item.minMaxPrice?.minPrice ?? item.price ?? null, max: item.minMaxPrice?.maxPrice ?? item.price ?? null },
        paymentMode: mode.mode, paymentLabel: mode.label, confirmation: confirmationOf(item.bookingConfirmCode ?? business.bookingConfirmCode),
        closed: !!item.isClosedBooking, timeUnit: item.bookingTimeUnitCode ?? '', bookingUrl: bookingUrl(typeId, businessId, String(item.bizItemId)),
        holidayRules: [...new Set(itemRules.map(holidayLabel))],
      };
    });
    return { business: info, items: mapped, publicHolidayItems };
  }
  async function menusOf(businessId: string, bizItemId: string, date: string, signal?: AbortSignal): Promise<NaverMenuCategory[]> {
    const categories = await client.query<RawOptionCategory[] | null>('option', { input: { businessId, bizItemId, startDate: date, lang: 'ko' } }, TTL.options, signal);
    return (categories ?? []).map(category => ({ categoryId: String(category.categoryId), name: squash(category.name), options: (category.options ?? []).map(option => ({ optionId: String(option.optionId), name: squash(option.name), price: option.price ?? null, normalPrice: option.normalPrice ?? null, soldOut: !!option.isSoldOut })) })).filter(category => category.options.length);
  }
  async function lookup(input: Record<string, unknown>, signal?: AbortSignal): Promise<NaverLookup> {
    const target = await resolveTarget(input, signal);
    const data = await businessData(target.businessId, signal);
    const result: NaverLookup = { business: data.business, items: data.items };
    if (target.bizItemId && data.items.some(item => item.bizItemId === target.bizItemId)) {
      result.selectedItemId = target.bizItemId;
      result.menus = await menusOf(target.businessId, target.bizItemId, todayKst(now()), signal).catch(() => []);
    }
    return result;
  }
  async function publicHolidays(from: string, to: string, signal?: AbortSignal): Promise<Set<string>> {
    const year = from.slice(0, 4);
    const map = await client.query<Record<string, { date: string }> | null>('holiday', { holidayParams: { startDate: `${year}-01-01`, endDate: `${Number(year) + 1}-12-31`, isRaw: true } }, TTL.holidays, signal).catch(() => null);
    return new Set(Object.keys(map ?? {}).filter(date => date >= from && date <= to));
  }
  function slotWindow(fromValue: unknown, toValue: unknown): { from: string; to: string } {
    const today = todayKst(now());
    const from = fromValue === undefined ? today : isDate(fromValue) ? fromValue : (() => { throw new FeatureError(400, 'from은 YYYY-MM-DD여야 합니다.'); })();
    const to = toValue === undefined ? shiftDate(from, 6) : isDate(toValue) ? toValue : (() => { throw new FeatureError(400, 'to는 YYYY-MM-DD여야 합니다.'); })();
    try { parseWhen(from, ZONE); parseWhen(to, ZONE); } catch (error) { throw new FeatureError(400, (error as Error).message); }
    const start = from < today ? today : from;
    if (to < start) throw new FeatureError(400, '조회 기간이 이미 지났거나 to가 from보다 앞섭니다.');
    if (Math.round((parseWhen(to, ZONE) - parseWhen(start, ZONE)) / 86_400_000) + 1 > MAX_SLOT_DAYS) throw new FeatureError(400, `조회 기간은 최대 ${MAX_SLOT_DAYS}일입니다.`);
    return { from: start, to };
  }
  async function openSlots(businessId: string, bizItemIds: string[] | undefined, window: { from: string; to: string }, signal?: AbortSignal, fresh = false): Promise<{ result: NaverSlotsResult; slots: OpenSlot[] }> {
    const data = await businessData(businessId, signal);
    const wanted = bizItemIds?.length ? data.items.filter(item => bizItemIds.includes(item.bizItemId)) : data.items.filter(item => !item.closed);
    if (bizItemIds?.length && wanted.length !== bizItemIds.length) throw new FeatureError(404, `업체에 없는 bizItemId: ${bizItemIds.filter(id => !wanted.some(item => item.bizItemId === id)).join(', ')}`);
    const holidays = wanted.some(item => data.publicHolidayItems.has(item.bizItemId)) ? await publicHolidays(window.from, window.to, signal) : new Set<string>();
    const excludedHolidays = new Set<string>();
    const items: NaverItemSlots[] = [], slots: OpenSlot[] = [];
    const queue = [...wanted];
    const worker = async () => {
      for (let item = queue.shift(); item; item = queue.shift()) {
        if (item.timeUnit === 'RT03') { items.push({ bizItemId: item.bizItemId, name: item.name, days: [], note: '일 단위 예약 상품은 시간 슬롯 조회를 지원하지 않습니다.' }); continue; }
        const hourly = await client.query<{ bizItemSchedule: { hourly: HourlyUnit[] | null } | null } | null>('hourlySchedule', { scheduleParams: { businessTypeId: data.business.businessTypeId, businessId, bizItemId: item.bizItemId, startDateTime: `${window.from}T00:00:00`, endDateTime: `${window.to}T23:59:59`, fixedTime: true, includesHolidaySchedules: true } }, TTL.slots, signal, fresh);
        const excluded = data.publicHolidayItems.has(item.bizItemId) ? holidays : new Set<string>();
        for (const date of excluded) excludedHolidays.add(date);
        const open = openUnits(hourly?.bizItemSchedule?.hourly ?? [], now(), excluded);
        const days = new Map<string, string[]>();
        for (const unit of open) { const list = days.get(unit.date) ?? []; list.push(unit.time); days.set(unit.date, list); slots.push({ bizItemId: item.bizItemId, name: item.name, ...unit }); }
        items.push({ bizItemId: item.bizItemId, name: item.name, days: [...days].map(([date, times]) => ({ date, weekday: koreanWeekday({ y: Number(date.slice(0, 4)), m: Number(date.slice(5, 7)), d: Number(date.slice(8, 10)) }), times })) });
      }
    };
    await Promise.all(Array.from({ length: Math.min(4, wanted.length) }, worker));
    const order = new Map(wanted.map((item, index) => [item.bizItemId, index]));
    items.sort((a, b) => order.get(a.bizItemId)! - order.get(b.bizItemId)!);
    return { result: { businessId, businessName: data.business.name, from: window.from, to: window.to, items, excludedHolidays: [...excludedHolidays].sort(), fetchedAt: new Date(now()).toISOString() }, slots: slots.sort((a, b) => a.epoch - b.epoch) };
  }

  // -- Calendar feeds (private ICS URLs live only in Keychain) --
  const feedRows = (sessionId: string) => db.prepare('SELECT * FROM naver_booking_calendars WHERE session_id=? ORDER BY created_at').all(sessionId) as unknown as FeedRow[];
  const publicFeed = (row: FeedRow): CalendarFeedInfo => ({ id: row.id, sessionId: row.session_id, label: row.label, host: row.host, createdAt: iso(row.created_at)!, lastFetchedAt: iso(row.last_fetched_at), lastError: row.last_error, eventCount: row.event_count });
  const feedKey = (id: string) => `naver-booking-ics-${id}`;
  function feedUrl(value: unknown): URL {
    let url: URL;
    try { url = new URL(str(value, '캘린더 주소', 4000).replace(/^webcals?:\/\//i, 'https://')); } catch (error) { if (error instanceof FeatureError) throw error; throw new FeatureError(400, '올바른 iCal(ICS) 주소가 아닙니다.'); }
    if (url.protocol !== 'https:' || url.username || url.password) throw new FeatureError(400, 'HTTPS iCal 주소만 지원합니다(webcal:// 주소는 자동 변환).');
    return url;
  }
  async function download(url: string, signal?: AbortSignal): Promise<string> {
    let response: Response;
    try { response = await fetcher(url, { signal: AbortSignal.any([signal ?? lifetime.signal, AbortSignal.timeout(20_000)]), headers: { accept: 'text/calendar, text/plain;q=0.8, */*;q=0.1', 'user-agent': 'My-bot calendar' } }); }
    catch { throw new FeatureError(502, '캘린더 주소에 연결하지 못했습니다.'); }
    if (!response.ok) throw new FeatureError(502, `캘린더를 가져오지 못했습니다(HTTP ${response.status}). 비공개 주소가 바뀌었는지 확인하세요.`);
    if (Number(response.headers.get('content-length') ?? 0) > MAX_FEED_BYTES) throw new FeatureError(413, '캘린더 파일이 너무 큽니다(최대 10MB).');
    const body = await response.text();
    if (body.length > MAX_FEED_BYTES) throw new FeatureError(413, '캘린더 파일이 너무 큽니다(최대 10MB).');
    return body;
  }
  async function feedText(row: FeedRow, signal?: AbortSignal): Promise<string> {
    const cached = feedCache.get(row.id);
    if (cached && cached.expires > now()) return cached.text;
    const pending = (async () => {
      const stored = await vault.get<{ url: string }>(feedKey(row.id));
      if (!stored?.url) throw new FeatureError(409, `"${row.label}" 캘린더 주소를 보안 저장소에서 찾을 수 없습니다. 다시 추가하세요.`);
      return download(stored.url, signal);
    })();
    feedCache.set(row.id, { expires: now() + FEED_TTL, text: pending });
    pending.catch(() => feedCache.delete(row.id));
    return pending;
  }
  async function calendarBusy(sessionId: string, range: Interval, zone: string, signal?: AbortSignal): Promise<{ busy: Interval[]; feeds: string[]; warnings: string[] } | null> {
    const rows = feedRows(sessionId);
    if (!rows.length) return null;
    const busy: Interval[] = [], warnings = new Set<string>(), used: string[] = [];
    for (const row of rows) {
      try {
        const events = parseIcs(await feedText(row, signal), zone, warnings);
        busy.push(...busyIntervals(events, range, zone, warnings));
        used.push(row.label);
        db.prepare('UPDATE naver_booking_calendars SET last_fetched_at=?, last_error=NULL, event_count=? WHERE id=?').run(now(), events.length, row.id);
      } catch (error) {
        const message = error instanceof Error ? error.message.slice(0, 300) : '캘린더 오류';
        db.prepare('UPDATE naver_booking_calendars SET last_error=? WHERE id=?').run(message, row.id);
        warnings.add(`"${row.label}" 캘린더를 읽지 못했습니다: ${message}`);
      }
    }
    if (!used.length) throw new FeatureError(502, `연결된 캘린더를 하나도 읽지 못했습니다. ${[...warnings].join(' ')}`);
    return { busy, feeds: used, warnings: [...warnings] };
  }

  // -- Watches --
  const watchRow = (id: string) => db.prepare('SELECT * FROM naver_booking_watches WHERE id=?').get(id) as unknown as WatchRow | undefined;
  const sessionWatches = (sessionId: string) => db.prepare('SELECT * FROM naver_booking_watches WHERE session_id=? ORDER BY created_at').all(sessionId) as unknown as WatchRow[];
  const publicWatch = (row: WatchRow): NaverWatchInfo => {
    const data = JSON.parse(row.data) as WatchData;
    return { id: row.id, sessionId: row.session_id, businessId: data.businessId, businessName: data.businessName, bizItemIds: data.bizItemIds, itemNames: data.itemNames, window: data.window, constraints: data.constraints, mode: data.mode, intervalMinutes: data.intervalMinutes, enabled: !!row.enabled, lastCheckedAt: iso(row.last_checked_at), lastError: row.last_error, lastMatchCount: row.last_match_count, nextCheckAt: row.enabled ? iso(row.next_check_at) : null, createdAt: iso(row.created_at)! };
  };
  async function createWatch(sessionId: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<NaverWatchInfo> {
    requireSession(context, sessionId);
    if (sessionWatches(sessionId).length >= 20) throw new FeatureError(409, '봇당 감시는 최대 20개입니다.');
    const businessId = digits(input.businessId, 'businessId');
    const bizItemIds = optionalList(input.bizItemIds, 'bizItemIds') ?? [];
    const data = await businessData(businessId, signal);
    const items = bizItemIds.length ? data.items.filter(item => bizItemIds.includes(item.bizItemId)) : data.items.filter(item => !item.closed);
    if (bizItemIds.length && items.length !== bizItemIds.length) throw new FeatureError(404, '업체에 없는 bizItemId가 있습니다.');
    const window: WatchData['window'] = {};
    if (input.from !== undefined || input.to !== undefined) {
      if (!isDate(input.from) || !isDate(input.to)) throw new FeatureError(400, 'from/to는 YYYY-MM-DD여야 합니다.');
      if (input.to < input.from) throw new FeatureError(400, '감시 기간이 올바르지 않습니다.');
      slotWindow(input.from, input.to); // Rejects windows already over or longer than 14 days.
      window.from = input.from; window.to = input.to;
    } else {
      const days = input.days === undefined ? 7 : Number(input.days);
      if (!Number.isInteger(days) || days < 1 || days > MAX_SLOT_DAYS) throw new FeatureError(400, `days는 1–${MAX_SLOT_DAYS}여야 합니다.`);
      window.days = days;
    }
    const constraints: NaverWatchConstraints = {};
    const weekdays = weekdaysOf(input.weekdays); if (weekdays) constraints.weekdays = weekdays;
    const earliest = clockOf(input.earliest, 'earliest'); if (earliest) constraints.earliest = earliest;
    const latest = clockOf(input.latest, 'latest'); if (latest) constraints.latest = latest;
    if (input.useCalendar === true) {
      constraints.useCalendar = true;
      const duration = input.durationMinutes === undefined ? 60 : Number(input.durationMinutes);
      if (!Number.isInteger(duration) || duration < 15 || duration > 600) throw new FeatureError(400, 'durationMinutes는 15–600이어야 합니다.');
      constraints.durationMinutes = duration;
    }
    const mode = input.mode === 'ask' ? 'ask' : input.mode === undefined || input.mode === 'notify' ? 'notify' : (() => { throw new FeatureError(400, 'mode는 notify 또는 ask입니다.'); })();
    const intervalMinutes = input.intervalMinutes === undefined ? 10 : Number(input.intervalMinutes);
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < MIN_WATCH_MINUTES || intervalMinutes > 1440) throw new FeatureError(400, `확인 주기는 ${MIN_WATCH_MINUTES}–1440분입니다(네이버 부하를 줄이기 위해 최소 5분).`);
    const watch: WatchData = { businessId, businessName: data.business.name, bizItemIds: items.map(item => item.bizItemId), itemNames: items.map(item => item.name), window, constraints, mode, intervalMinutes };
    const id = randomUUID(), at = now();
    requireSession(context, sessionId);
    // The first check runs soon and only records the baseline: slots already open at creation are not "new".
    db.prepare('INSERT INTO naver_booking_watches(id,session_id,data,enabled,next_check_at,failures,seen,created_at) VALUES(?,?,?,?,?,?,?,?)').run(id, sessionId, JSON.stringify(watch), 1, at, 0, 'null', at);
    context.changed('naver-booking', sessionId);
    void pollNow(id).catch(() => undefined);
    return publicWatch(watchRow(id)!);
  }
  function deleteWatch(sessionId: string | null, id: string): void {
    const row = watchRow(id);
    if (!row || (sessionId && row.session_id !== sessionId)) throw new FeatureError(404, '감시를 찾을 수 없습니다.');
    db.prepare('DELETE FROM naver_booking_watches WHERE id=?').run(id);
    context.changed('naver-booking', row.session_id);
  }
  async function checkWatch(row: WatchRow): Promise<void> {
    const data = JSON.parse(row.data) as WatchData, at = now(), today = todayKst(at);
    if (data.window.to && data.window.to < today) {
      db.prepare('UPDATE naver_booking_watches SET enabled=0, last_checked_at=?, last_error=? WHERE id=?').run(at, '감시 기간이 끝나 중지했습니다.', row.id);
      context.changed('naver-booking', row.session_id);
      return;
    }
    try {
      const window = data.window.days ? { from: today, to: shiftDate(today, data.window.days - 1) } : slotWindow(data.window.from! < today ? today : data.window.from, data.window.to);
      const { slots } = await openSlots(data.businessId, data.bizItemIds, window, lifetime.signal, true);
      let free: Interval[] | null = null;
      if (data.constraints.useCalendar) {
        const range = { start: parseWhen(window.from, ZONE), end: parseWhen(window.to, ZONE, true) };
        const calendar = await calendarBusy(row.session_id, range, ZONE, lifetime.signal);
        if (calendar) free = freeTime(calendar.busy, range, { zone: ZONE, workingHours: { start: '00:00', end: '24:00' }, minMinutes: data.constraints.durationMinutes ?? 60 });
      }
      const candidates = planCandidates(slots, free, { durationMinutes: data.constraints.durationMinutes ?? 30, weekdays: data.constraints.weekdays, earliest: data.constraints.earliest, latest: data.constraints.latest, limit: 50 });
      const matches = candidates.flatMap(candidate => candidate.items.map(item => ({ key: `${item.bizItemId}@${candidate.date}T${candidate.time}`, candidate, item })));
      const previous = JSON.parse(row.seen) as string[] | null;
      const fresh = previous ? matches.filter(match => !previous.includes(match.key)) : [];
      const seen = [...new Set([...(previous ?? []).filter(key => key.slice(key.indexOf('@') + 1, key.indexOf('@') + 11) >= today), ...matches.map(match => match.key)])].slice(-2000);
      db.prepare('UPDATE naver_booking_watches SET seen=?, failures=0, last_checked_at=?, last_error=NULL, last_match_count=?, next_check_at=? WHERE id=?').run(JSON.stringify(seen), at, matches.length, at + data.intervalMinutes * 60_000, row.id);
      if (fresh.length) await notifyWatch(row, data, fresh);
    } catch (error) {
      const failures = row.failures + 1, delay = Math.min(MAX_WATCH_BACKOFF_MINUTES, data.intervalMinutes * 2 ** failures);
      db.prepare('UPDATE naver_booking_watches SET failures=?, last_checked_at=?, last_error=?, next_check_at=? WHERE id=?').run(failures, at, error instanceof Error ? error.message.slice(0, 300) : '확인 실패', at + delay * 60_000, row.id);
    }
    context.changed('naver-booking', row.session_id);
  }
  async function notifyWatch(row: WatchRow, data: WatchData, fresh: { candidate: PlanCandidate; item: { bizItemId: string; name: string } }[]): Promise<void> {
    const lines = new Map<string, string[]>();
    for (const { candidate, item } of fresh) { const key = `${item.name} (bizItemId ${item.bizItemId}) · ${candidate.date}(${candidate.weekday})`; const list = lines.get(key) ?? []; list.push(candidate.time); lines.set(key, list); }
    const body = [`[네이버 예약 감시 · ${data.businessName}]`, `감시 ID ${row.id} · 새로 열린 예약 가능 시간 ${fresh.length}건 (businessId ${data.businessId}):`, ...[...lines].slice(0, 30).map(([key, times]) => `- ${key}: ${times.join(', ')}`)].join('\n');
    const modelInstructions = data.mode === 'ask'
      ? 'This turn was triggered by your Naver booking watch, not by the user. Briefly tell the user which newly opened slot fits best and ASK whether to reserve it (designer, date, time, menu). Do NOT call naver_booking_reserve in this turn: wait for the user\'s explicit reply; the reservation then still requires the user\'s approval card. Slots may disappear at any time.'
      : 'This turn was triggered by your Naver booking watch, not by the user. Briefly notify the user about the newly opened slots. Do not reserve anything; only act on a later explicit request from the user.';
    await context.submit(row.session_id, body, { source: 'routine', modelInstructions });
  }
  /** All checks run one at a time; rows are re-read so deleted or paused watches are skipped. */
  function pollNow(watchId?: string): Promise<void> {
    const run = chain.then(async () => {
      const ids = watchId ? [watchId] : (db.prepare('SELECT id FROM naver_booking_watches WHERE enabled=1 AND next_check_at<=? ORDER BY next_check_at LIMIT 10').all(now()) as { id: string }[]).map(row => row.id);
      for (const id of ids) {
        const row = watchRow(id);
        if (closed || !row?.enabled || context.deletingSessions.has(row.session_id)) continue;
        await checkWatch(row);
      }
    });
    chain = run.catch(() => undefined);
    return run;
  }
  const timer = autoPoll ? setInterval(() => {
    if (closed || timerBusy || !context.isReady()) return;
    timerBusy = true;
    void pollNow().catch(() => undefined).finally(() => { timerBusy = false; });
  }, 30_000) : null;
  timer?.unref();

  // -- Browser work --
  const recordHuman = (sessionId: string, outcome: FlowOutcome) => {
    if (outcome.status === 'needs_human') pendingHuman.set(sessionId, { step: outcome.step ?? '', message: outcome.message, at: new Date(now()).toISOString() });
    else pendingHuman.delete(sessionId);
    context.changed('naver-booking', sessionId);
  };
  async function reservePlan(input: Record<string, unknown>, signal: AbortSignal): Promise<ReservePlan | FlowOutcome & { alternatives?: string[]; menus?: NaverMenuCategory[] }> {
    const businessId = digits(input.businessId, 'businessId');
    if (!isDate(input.date)) throw new FeatureError(400, 'date는 YYYY-MM-DD여야 합니다.');
    const time = clockOf(input.time, 'time');
    if (!time || !/^\d{2}:\d{2}$/.test(time)) throw new FeatureError(400, 'time은 24시간 HH:MM이어야 합니다(예: 14:30).');
    const data = await businessData(businessId, signal);
    const wantedItem = str(input.item, 'item(디자이너·상품 ID 또는 이름)');
    const item = data.items.find(candidate => candidate.bizItemId === wantedItem) ?? (() => {
      const matches = data.items.filter(candidate => compact(candidate.name) === compact(wantedItem) || compact(candidate.name).includes(compact(wantedItem)));
      if (matches.length > 1) throw new FeatureError(400, `"${wantedItem}"에 해당하는 상품이 여러 개입니다: ${matches.map(match => `${match.name}(${match.bizItemId})`).join(', ')}`);
      return matches[0];
    })();
    if (!item) throw new FeatureError(404, `업체에 "${wantedItem}" 상품·디자이너가 없습니다. naver_booking_lookup으로 확인하세요.`);
    if (item.closed) throw new FeatureError(409, `${item.name}은(는) 현재 예약을 받지 않습니다.`);
    const { slots } = await openSlots(businessId, [item.bizItemId], slotWindow(input.date, input.date), signal, true);
    if (!slots.some(slot => slot.date === input.date && slot.time === time)) return { status: 'aborted', step: 'unavailable', message: `${input.date} ${time}에는 ${item.name} 예약이 열려 있지 않습니다.`, alternatives: slots.map(slot => slot.time) };
    const categories = await menusOf(businessId, item.bizItemId, input.date, signal);
    const requested = input.menus === undefined || input.menus === null ? [] : Array.isArray(input.menus) && input.menus.length <= 10 && input.menus.every(menu => typeof menu === 'string' && menu.trim()) ? input.menus as string[] : (() => { throw new FeatureError(400, 'menus는 메뉴 이름 또는 optionId 문자열 배열(최대 10개)입니다.'); })();
    if (categories.length && !requested.length) return { status: 'aborted', step: 'menu_required', message: '이 상품은 시술 메뉴 선택이 필요합니다. menus에 메뉴 이름을 넣어 다시 요청하세요.', menus: categories };
    const menus = requested.map(wanted => {
      const all = categories.flatMap(category => category.options.map(option => ({ category: category.name, option })));
      const exact = all.filter(entry => entry.option.optionId === wanted.trim() || compact(entry.option.name) === compact(wanted));
      const found = exact.length ? exact : all.filter(entry => compact(entry.option.name).includes(compact(wanted)));
      if (found.length !== 1) throw new FeatureError(400, found.length ? `메뉴 "${wanted}"가 여러 개와 일치합니다: ${found.map(entry => entry.option.name).join(', ')}` : `메뉴 "${wanted}"를 찾을 수 없습니다.`);
      if (found[0]!.option.soldOut) throw new FeatureError(409, `메뉴 "${found[0]!.option.name}"은(는) 품절입니다.`);
      return { category: found[0]!.category, name: found[0]!.option.name };
    });
    const note = input.note === undefined || input.note === null || input.note === '' ? undefined : str(input.note, '요청사항', 500);
    // lang=ko: on-screen verification compares Korean labels; an English browser locale would otherwise translate the page.
    const url = `${item.bookingUrl}?lang=ko&startDate=${input.date}&startDateTime=${encodeURIComponent(`${input.date}T${time}:00+09:00`)}`;
    return { url, businessName: data.business.name, serviceName: data.business.name, itemName: item.name, date: input.date, time, menus, note, paymentMode: item.paymentMode, paymentLabel: item.paymentLabel, confirmation: item.confirmation };
  }
  const AUTONOMOUS = new Set(['routine', 'slack', 'mail', 'group', 'handoff']);

  // -- Tools --
  const tools: LocalTool[] = [
    {
      name: 'naver_booking_lookup', risk: 'read',
      description: 'Resolve a Naver Booking shop from a place/map/booking URL (or placeId/businessId): shop name, address, confirmation type (instant 바로확정 vs request 신청 후 확정), and its booking items (designers/products) with bizItemId, short description, price range and payment mode (onsite = pay at the shop, no online payment; prepay/deposit/post_charge = payment at booking, human-only). With a bizItemId (or an item URL) it also lists that item\'s menus (시술 메뉴). Public data, no login.',
      inputSchema: { type: 'object', additionalProperties: false, properties: { url: { type: 'string', description: 'naver.me / map.naver.com / m.place.naver.com / m.booking.naver.com URL' }, placeId: { type: 'string' }, businessId: { type: 'string' }, bizItemId: { type: 'string' } } },
      async execute(input, call) { requireSession(context, call.sessionId); return text(await lookup(input, call.signal)); },
    },
    {
      name: 'naver_booking_slots', risk: 'read',
      description: 'Open reservation start times (KST, 24h HH:MM, 30-minute units) per booking item and date for a Naver Booking shop between from and to (YYYY-MM-DD, at most 14 days; default today+6). Only future, not-full units on business/sale days are listed; public holidays are excluded when the shop closes on them. Cached 60 s.',
      inputSchema: { type: 'object', required: ['businessId'], additionalProperties: false, properties: { businessId: { type: 'string' }, bizItemIds: { type: 'array', items: { type: 'string' }, maxItems: 50 }, from: { type: 'string', description: 'YYYY-MM-DD' }, to: { type: 'string', description: 'YYYY-MM-DD' } } },
      async execute(input, call) {
        requireSession(context, call.sessionId);
        const { result } = await openSlots(digits(input.businessId, 'businessId'), optionalList(input.bizItemIds, 'bizItemIds'), slotWindow(input.from, input.to), call.signal);
        return text({ ...result, items: result.items.map(item => ({ ...item, days: item.days.map(day => `${day.date}(${day.weekday}) ${day.times.join(' ')}`) })) });
      },
    },
    {
      name: 'calendar_free_time', risk: 'read',
      description: 'Free time from the user\'s private calendar feeds (iCal/ICS added in Plugins → 네이버 예약) between from and to, inside working hours (default 09:00–21:00 every day), keeping gaps of at least minDurationMinutes (default 60). Recurring events are expanded (DAILY/WEEKLY/MONTHLY/YEARLY with COUNT/UNTIL/BYDAY/BYMONTHDAY/BYMONTH/EXDATE; other RRULE parts are reported in warnings). Event titles are never returned.',
      inputSchema: { type: 'object', required: ['from', 'to'], additionalProperties: false, properties: { from: { type: 'string', description: 'YYYY-MM-DD or ISO date-time' }, to: { type: 'string', description: 'YYYY-MM-DD (inclusive) or ISO date-time' }, workingHours: { type: 'object', additionalProperties: false, properties: { start: { type: 'string' }, end: { type: 'string' }, days: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 } } } }, minDurationMinutes: { type: 'integer', minimum: 5, maximum: 1440 }, timeZone: { type: 'string', description: 'IANA zone, default Asia/Seoul' } } },
      async execute(input, call) {
        requireSession(context, call.sessionId);
        const zone = input.timeZone === undefined ? ZONE : resolveZone(str(input.timeZone, 'timeZone', 80)) ?? (() => { throw new FeatureError(400, '알 수 없는 시간대입니다.'); })();
        let range: Interval;
        try { range = { start: parseWhen(input.from, zone), end: parseWhen(input.to, zone, true) }; } catch (error) { throw new FeatureError(400, (error as Error).message); }
        if (range.end <= range.start || range.end - range.start > 62 * 86_400_000) throw new FeatureError(400, '기간은 1–62일이어야 합니다.');
        const calendar = await calendarBusy(call.sessionId, range, zone, call.signal);
        if (!calendar) return text({ connected: false, message: '연결된 캘린더가 없습니다. 사용자에게 플러그인 → 네이버 예약 → 캘린더에서 비공개 iCal 주소를 추가해 달라고 안내하세요.' });
        const minutes = input.minDurationMinutes === undefined ? 60 : Number(input.minDurationMinutes);
        let free: Interval[];
        try { free = freeTime(calendar.busy, range, { zone, workingHours: workingHoursOf(input.workingHours), minMinutes: minutes }); } catch (error) { throw new FeatureError(400, (error as Error).message); }
        return text({ timeZone: zone, calendars: calendar.feeds, warnings: calendar.warnings, free: free.map(item => ({ start: localIso(item.start, zone), end: localIso(item.end, zone), minutes: Math.round((item.end - item.start) / 60_000) })) });
      },
    },
    {
      name: 'naver_booking_plan', risk: 'read',
      description: 'Rank reservation candidates: open Naver Booking slots (from..to ≤ 14 days) intersected with the user\'s free calendar time for durationMinutes (default 60) and optional constraints (weekdays 0=Sun..6=Sat, earliest/latest start HH:MM, preferredTime). Each candidate is a start time with the items (designers) open then. Without connected calendars it ranks slots only and says so.',
      inputSchema: { type: 'object', required: ['businessId'], additionalProperties: false, properties: { businessId: { type: 'string' }, bizItemIds: { type: 'array', items: { type: 'string' }, maxItems: 50 }, durationMinutes: { type: 'integer', minimum: 15, maximum: 600 }, from: { type: 'string' }, to: { type: 'string' }, weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 } }, earliest: { type: 'string' }, latest: { type: 'string' }, preferredTime: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } } },
      async execute(input, call) {
        requireSession(context, call.sessionId);
        const window = slotWindow(input.from, input.to);
        const duration = input.durationMinutes === undefined ? 60 : Number(input.durationMinutes);
        if (!Number.isInteger(duration) || duration < 15 || duration > 600) throw new FeatureError(400, 'durationMinutes는 15–600이어야 합니다.');
        const { result, slots } = await openSlots(digits(input.businessId, 'businessId'), optionalList(input.bizItemIds, 'bizItemIds'), window, call.signal);
        const range = { start: parseWhen(window.from, ZONE), end: parseWhen(window.to, ZONE, true) };
        const calendar = await calendarBusy(call.sessionId, range, ZONE, call.signal);
        const free = calendar ? freeTime(calendar.busy, range, { zone: ZONE, workingHours: { start: '00:00', end: '24:00' }, minMinutes: duration }) : null;
        const candidates = planCandidates(slots, free, { durationMinutes: duration, weekdays: weekdaysOf(input.weekdays), earliest: clockOf(input.earliest, 'earliest'), latest: clockOf(input.latest, 'latest'), preferredTime: clockOf(input.preferredTime, 'preferredTime'), limit: input.limit === undefined ? 10 : Number(input.limit) });
        return text({ businessId: result.businessId, businessName: result.businessName, from: window.from, to: window.to, durationMinutes: duration, calendar: calendar ? { used: calendar.feeds, warnings: calendar.warnings } : { used: [], note: '연결된 캘린더가 없어 일정 충돌을 확인하지 않았습니다.' }, openSlotCount: slots.length, candidates });
      },
    },
    {
      name: 'naver_booking_reserve', risk: 'external',
      draft: { fields: [{ key: 'date', label: '날짜 (YYYY-MM-DD)', kind: 'text' }, { key: 'time', label: '시간 (24시간 HH:MM)', kind: 'text' }, { key: 'item', label: '디자이너·상품 (bizItemId 또는 이름)', kind: 'text' }, { key: 'menus', label: '시술 메뉴', kind: 'list' }, { key: 'note', label: '요청사항', kind: 'textarea' }] },
      description: 'Reserve a Naver Booking slot in the bot\'s own logged-in computer browser after the user approves (the approval card shows and lets the user edit date, time, designer/item, menus and note). Re-checks the slot, selects date/time/menus, opens the confirmation screen, re-reads shop/designer/date/time/menus and aborts on any mismatch. Completes automatically ONLY for on-site-payment shops; login, CAPTCHA, extra verification, prepayment/deposit or any payment PIN returns status "needs_human" with exact instructions for the user (the bot never types passwords or PINs). dry_run=true stops right before the final click and reports the button it would press. Never call from a watch notification turn; ask the user first.',
      inputSchema: { type: 'object', required: ['businessId', 'item', 'date', 'time'], additionalProperties: false, properties: { businessId: { type: 'string' }, item: { type: 'string', description: 'bizItemId or exact designer/product name' }, date: { type: 'string', description: 'YYYY-MM-DD' }, time: { type: 'string', description: '24h HH:MM (KST)' }, menus: { type: 'array', items: { type: 'string' }, maxItems: 10, description: 'Menu names or optionIds from naver_booking_lookup' }, note: { type: 'string', maxLength: 500, description: '요청사항 (no personal secrets)' }, dry_run: { type: 'boolean' } } },
      async execute(input, call) {
        requireSession(context, call.sessionId);
        const dryRun = input.dry_run === true;
        const source = context.submission(call.turnId)?.source;
        if (!dryRun && source && AUTONOMOUS.has(source)) return { ...text({ status: 'refused', message: '자동 실행(감시 알림·외부 메시지) 턴에서는 예약을 확정할 수 없습니다. 사용자에게 먼저 물어보고, 사용자가 답하면 그때 다시 요청하세요.' }), isError: true };
        const plan = await reservePlan(input, call.signal);
        if ('status' in plan) return text(plan);
        const outcome = await browser(call.sessionId, call.signal, driver => reserveFlow(driver, plan, { dryRun, signal: call.signal }));
        recordHuman(call.sessionId, outcome);
        return text({ ...outcome, request: { shop: plan.businessName, item: plan.itemName, date: plan.date, time: plan.time, menus: plan.menus.map(menu => menu.name), payment: plan.paymentLabel, confirmation: plan.confirmation, dryRun } });
      },
    },
    {
      name: 'naver_booking_my_reservations', risk: 'read',
      description: 'List the user\'s Naver Booking reservations (bookingId + card text) from the bot\'s logged-in computer browser (m.booking.naver.com/my/bookings). Returns needs_human when Naver login is required.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      async execute(_input, call) {
        requireSession(context, call.sessionId);
        const outcome = await browser(call.sessionId, call.signal, driver => myReservationsFlow(driver));
        recordHuman(call.sessionId, outcome);
        return text(outcome);
      },
    },
    {
      name: 'naver_booking_cancel', risk: 'external',
      draft: { fields: [{ key: 'bookingId', label: '예약 ID', kind: 'text' }, { key: 'reason', label: '취소 사유', kind: 'text' }] },
      description: 'Cancel one Naver Booking reservation in the bot\'s logged-in browser after the user approves. Opens the reservation, verifies shopName/date(/time) on screen before each click and aborts on mismatch. Get bookingId from naver_booking_my_reservations. dry_run=true stops before the first cancel click.',
      inputSchema: { type: 'object', required: ['bookingId', 'shopName', 'date'], additionalProperties: false, properties: { bookingId: { type: 'string' }, shopName: { type: 'string' }, date: { type: 'string', description: 'YYYY-MM-DD' }, time: { type: 'string', description: 'HH:MM' }, reason: { type: 'string', maxLength: 100 }, dry_run: { type: 'boolean' } } },
      async execute(input, call) {
        requireSession(context, call.sessionId);
        const dryRun = input.dry_run === true, source = context.submission(call.turnId)?.source;
        if (!dryRun && source && AUTONOMOUS.has(source)) return { ...text({ status: 'refused', message: '자동 실행 턴에서는 예약을 취소할 수 없습니다. 사용자에게 먼저 확인하세요.' }), isError: true };
        if (!isDate(input.date)) throw new FeatureError(400, 'date는 YYYY-MM-DD여야 합니다.');
        const plan: CancelPlan = { bookingId: digits(input.bookingId, 'bookingId'), shopName: str(input.shopName, 'shopName'), date: input.date, time: clockOf(input.time, 'time'), reason: input.reason === undefined ? undefined : str(input.reason, 'reason', 100) };
        const outcome = await browser(call.sessionId, call.signal, driver => cancelFlow(driver, plan, { dryRun, signal: call.signal }));
        recordHuman(call.sessionId, outcome);
        return text(outcome);
      },
    },
    {
      name: 'naver_booking_watch_create', risk: 'write',
      description: 'Watch a Naver Booking shop for newly opened slots. The server checks every intervalMinutes (min 5, default 10; backs off on errors) over a rolling `days` window (default 7, max 14) or fixed from/to, filtered by weekdays/earliest/latest and optionally the user\'s free calendar time (useCalendar + durationMinutes). Slots open at creation are the baseline; only newly opened ones are posted to this bot once (deduplicated). mode "notify" just informs; "ask" asks the user whether to reserve. It never reserves by itself.',
      inputSchema: { type: 'object', required: ['businessId'], additionalProperties: false, properties: { businessId: { type: 'string' }, bizItemIds: { type: 'array', items: { type: 'string' }, maxItems: 50 }, days: { type: 'integer', minimum: 1, maximum: 14 }, from: { type: 'string' }, to: { type: 'string' }, weekdays: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 6 } }, earliest: { type: 'string' }, latest: { type: 'string' }, useCalendar: { type: 'boolean' }, durationMinutes: { type: 'integer', minimum: 15, maximum: 600 }, mode: { enum: ['notify', 'ask'] }, intervalMinutes: { type: 'integer', minimum: 5, maximum: 1440 } } },
      async execute(input, call) { return text(await createWatch(call.sessionId, input, call.signal)); },
    },
    {
      name: 'naver_booking_watch_list', risk: 'read',
      description: 'List this bot\'s Naver Booking slot watches with their status.',
      inputSchema: { type: 'object', additionalProperties: false, properties: {} },
      async execute(_input, call) { requireSession(context, call.sessionId); return text({ watches: sessionWatches(call.sessionId).map(publicWatch) }); },
    },
    {
      name: 'naver_booking_watch_delete', risk: 'write',
      description: 'Delete one of this bot\'s Naver Booking watches by id.',
      inputSchema: { type: 'object', required: ['watchId'], additionalProperties: false, properties: { watchId: { type: 'string' } } },
      async execute(input, call) { requireSession(context, call.sessionId); deleteWatch(call.sessionId, str(input.watchId, 'watchId', 100)); return text({ deleted: true }); },
    },
  ];
  for (const tool of tools) { if (context.tools.has(tool.name)) throw new Error(`Duplicate tool ${tool.name}`); context.tools.set(tool.name, tool); }

  // -- Routes (plugins panel) --
  const sessionOf = (value: unknown) => { const id = typeof value === 'string' ? value : ''; requireSession(context, id); return id; };
  app.use('/api/naver-booking', route((req, _res, next) => {
    if (closed) throw new FeatureError(503, '네이버 예약 서비스가 종료 중입니다.');
    if (['POST', 'PUT', 'PATCH'].includes(req.method) && (!req.is('application/json') || !req.body || typeof req.body !== 'object' || Array.isArray(req.body))) throw new FeatureError(400, 'JSON 객체가 필요합니다.');
    next();
  }));
  app.post('/api/naver-booking/lookup', route(async (req, res) => { res.set('Cache-Control', 'no-store').json(await lookup(req.body)); }));
  app.post('/api/naver-booking/slots', route(async (req, res) => {
    const { result } = await openSlots(digits(req.body.businessId, 'businessId'), optionalList(req.body.bizItemIds, 'bizItemIds'), slotWindow(req.body.from, req.body.to));
    res.set('Cache-Control', 'no-store').json(result);
  }));
  app.get('/api/naver-booking/status', route((req, res) => {
    const sessionId = sessionOf(req.query.sessionId);
    res.set('Cache-Control', 'no-store').json({ pending: pendingHuman.get(sessionId) ?? null, keychain: secureStorageSupported() || options.vault !== undefined });
  }));
  app.post('/api/naver-booking/login-status', route(async (req, res) => {
    const sessionId = sessionOf(req.body.sessionId);
    let status: NaverLoginStatus;
    try {
      const loggedIn = await browser(sessionId, AbortSignal.timeout(90_000), driver => driver.loggedIn());
      status = { loggedIn, detail: loggedIn ? '봇 컴퓨터 브라우저가 네이버에 로그인되어 있습니다.' : '봇 컴퓨터 브라우저가 네이버에 로그인되어 있지 않습니다. 아래 실시간 화면에서 "직접 제어"로 nid.naver.com에 직접 로그인하세요.' };
    } catch (error) { status = { loggedIn: null, detail: error instanceof Error ? error.message : '로그인 상태를 확인하지 못했습니다.' }; }
    if (status.loggedIn && pendingHuman.get(sessionId)?.step === BLOCKER_MESSAGES.login.step) pendingHuman.delete(sessionId);
    res.json(status);
  }));
  app.get('/api/naver-booking/calendars', route((req, res) => { res.set('Cache-Control', 'no-store').json({ feeds: feedRows(sessionOf(req.query.sessionId)).map(publicFeed) }); }));
  app.post('/api/naver-booking/calendars', route(async (req, res) => {
    const sessionId = sessionOf(req.body.sessionId);
    const label = str(req.body.label, '이름', 60).replace(/[\r\n]/g, ' ');
    const url = feedUrl(req.body.url);
    if (feedRows(sessionId).length >= 10) throw new FeatureError(409, '봇당 캘린더는 최대 10개입니다.');
    const body = await download(url.href);
    let events: number;
    try { events = parseIcs(body).length; } catch (error) { throw new FeatureError(400, `캘린더를 읽을 수 없습니다: ${(error as Error).message}`); }
    const id = randomUUID();
    await vault.set(feedKey(id), { url: url.href });
    try {
      sessionOf(sessionId);
      db.prepare('INSERT INTO naver_booking_calendars(id,session_id,label,host,created_at,last_fetched_at,last_error,event_count) VALUES(?,?,?,?,?,?,?,?)').run(id, sessionId, label, url.hostname, now(), now(), null, events);
    } catch (error) { await vault.delete(feedKey(id)).catch(() => undefined); throw error; }
    feedCache.set(id, { expires: now() + FEED_TTL, text: Promise.resolve(body) });
    context.changed('naver-booking', sessionId);
    res.status(201).json({ feed: publicFeed(db.prepare('SELECT * FROM naver_booking_calendars WHERE id=?').get(id) as unknown as FeedRow) });
  }));
  async function removeFeed(row: FeedRow): Promise<void> {
    feedCache.delete(row.id);
    await vault.delete(feedKey(row.id));
    db.prepare('DELETE FROM naver_booking_calendars WHERE id=?').run(row.id);
    context.changed('naver-booking', row.session_id);
  }
  app.delete('/api/naver-booking/calendars/:id', route(async (req, res) => {
    const row = db.prepare('SELECT * FROM naver_booking_calendars WHERE id=?').get(String(req.params.id)) as unknown as FeedRow | undefined;
    if (!row) throw new FeatureError(404, '캘린더를 찾을 수 없습니다.');
    await removeFeed(row);
    res.json({ removed: true });
  }));
  app.get('/api/naver-booking/watches', route((req, res) => { res.set('Cache-Control', 'no-store').json({ watches: sessionWatches(sessionOf(req.query.sessionId)).map(publicWatch) }); }));
  app.post('/api/naver-booking/watches', route(async (req, res) => { res.status(201).json({ watch: await createWatch(sessionOf(req.body.sessionId), req.body) }); }));
  app.patch('/api/naver-booking/watches/:id', route((req, res) => {
    const row = watchRow(String(req.params.id));
    if (!row) throw new FeatureError(404, '감시를 찾을 수 없습니다.');
    if (typeof req.body.enabled !== 'boolean') throw new FeatureError(400, 'enabled(boolean)가 필요합니다.');
    db.prepare('UPDATE naver_booking_watches SET enabled=?, failures=0, next_check_at=? WHERE id=?').run(req.body.enabled ? 1 : 0, now(), row.id);
    context.changed('naver-booking', row.session_id);
    res.json({ watch: publicWatch(watchRow(row.id)!) });
  }));
  app.post('/api/naver-booking/watches/:id/check', route(async (req, res) => {
    const row = watchRow(String(req.params.id));
    if (!row) throw new FeatureError(404, '감시를 찾을 수 없습니다.');
    if (row.last_checked_at && now() - row.last_checked_at < 60_000) throw new FeatureError(429, '방금 확인했습니다. 1분 뒤 다시 시도하세요.');
    if (!row.enabled) throw new FeatureError(409, '중지된 감시입니다.');
    await pollNow(row.id);
    res.json({ watch: publicWatch(watchRow(row.id)!) });
  }));
  app.delete('/api/naver-booking/watches/:id', route((req, res) => { deleteWatch(null, String(req.params.id)); res.json({ deleted: true }); }));

  const cleanup = async (sessionId: string) => {
    pendingHuman.delete(sessionId);
    for (const row of feedRows(sessionId)) await removeFeed(row);
    db.prepare('DELETE FROM naver_booking_watches WHERE session_id=?').run(sessionId);
  };
  context.beforeDeleteSession.add(cleanup);
  return {
    pollNow,
    async close() {
      closed = true; lifetime.abort();
      clearInterval(timer ?? undefined);
      context.beforeDeleteSession.delete(cleanup);
      for (const tool of tools) if (context.tools.get(tool.name) === tool) context.tools.delete(tool.name);
      await chain;
    },
  };
}
