import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { Store } from './store.js';
import { FeatureError, type FeatureContext, type SubmitOptions } from './feature-context.js';
import type { SecretStorage } from './secrets.js';
import { busyIntervals, freeTime, localIso, parseIcs, parseWhen } from './ics-calendar.js';
import {
  classifyScreen, installNaverBooking, openUnits, parseNaverUrl, paymentModeOf, planCandidates, reserveFlow, verifyRequestScreen,
  type BookingDriver, type HourlyUnit, type OpenSlot, type ReservePlan, type ScreenSnapshot,
} from './naver-booking.js';

const KST = 'Asia/Seoul';
const at = (value: string) => parseWhen(value, KST);
const NOW = at('2026-10-27T10:00');

// ---- Slot parsing ------------------------------------------------------------------------------
const unit = (local: string, patch: Partial<HourlyUnit> = {}): HourlyUnit => ({
  unitStartTime: `${local.replace('T', ' ')}:00`, unitStartDateTime: new Date(at(local)).toISOString(),
  unitBookingCount: 0, unitStock: 1, isUnitBusinessDay: true, isUnitSaleDay: true, isHoliday: false, ...patch,
});

test('open slots: business+sale day, not full, future, not a shop holiday', () => {
  const units = [
    unit('2026-10-27T09:30'), // past
    unit('2026-10-27T11:00'),
    unit('2026-10-27T11:30', { unitBookingCount: 1 }), // full
    unit('2026-10-27T12:00', { isUnitBusinessDay: false }),
    unit('2026-10-27T12:30', { isUnitSaleDay: false }),
    unit('2026-10-28T10:00', { unitStock: 3, unitBookingCount: 2 }),
    unit('2026-12-25T10:00'), // public holiday when the item closes on them
  ];
  const open = openUnits(units, NOW, new Set(['2026-12-25']));
  assert.deepEqual(open.map(item => `${item.date} ${item.time}`), ['2026-10-27 11:00', '2026-10-28 10:00']);
  assert.equal(open[0]!.epoch, at('2026-10-27T11:00'));
});

test('payment modes: post-payment shops are on-site; deposit/prepay/immediate charge are human-only', () => {
  assert.equal(paymentModeOf({ paymentSettingJson: { paymentMoment: 'POST' }, isOnsitePayment: false, isNPayUsed: true }, { useImmediateChargingInPostPayment: false }).mode, 'onsite');
  assert.equal(paymentModeOf({ paymentSettingJson: { paymentMoment: 'POST' }, isOnsitePayment: false, isNPayUsed: true }, { useImmediateChargingInPostPayment: true }).mode, 'post_charge');
  assert.equal(paymentModeOf({ paymentSettingJson: { paymentMoment: 'PRE' }, isOnsitePayment: false, isNPayUsed: true }, null).mode, 'prepay');
  assert.equal(paymentModeOf({ paymentSettingJson: { paymentMoment: 'POST', downPayment: '10000' }, isOnsitePayment: false, isNPayUsed: true }, null).mode, 'deposit');
  assert.equal(paymentModeOf({ paymentSettingJson: null, isOnsitePayment: false, isNPayUsed: false }, null).mode, 'onsite');
});

test('URL resolution covers booking, place, map and short links', () => {
  assert.deepEqual(parseNaverUrl('https://m.booking.naver.com/booking/13/bizes/1735450/items/8085987?startDate=2026-10-29'), { businessTypeId: 13, businessId: '1735450', bizItemId: '8085987' });
  assert.deepEqual(parseNaverUrl('https://map.naver.com/p/entry/place/2099063621?c=15.00'), { placeId: '2099063621' });
  assert.deepEqual(parseNaverUrl('https://m.place.naver.com/hairshop/2099063621/home'), { placeId: '2099063621' });
  assert.deepEqual(parseNaverUrl('https://naver.me/AbCdEf'), { shortUrl: 'https://naver.me/AbCdEf' });
  assert.throws(() => parseNaverUrl('https://evil.example/booking/13/bizes/1/items/2'), FeatureError);
});

// ---- Plan intersection -------------------------------------------------------------------------
const slot = (bizItemId: string, local: string): OpenSlot => ({ bizItemId, name: `디자이너 ${bizItemId}`, date: local.slice(0, 10), time: local.slice(11), epoch: at(local) });

test('plan: slot must fit inside free calendar time for the whole duration; constraints and ranking apply', () => {
  const slots = [slot('A', '2026-10-28T10:00'), slot('B', '2026-10-28T10:00'), slot('A', '2026-10-28T13:00'), slot('A', '2026-10-28T18:30'), slot('A', '2026-10-29T19:00'), slot('A', '2026-10-31T19:00')];
  const free = [{ start: at('2026-10-28T09:00'), end: at('2026-10-28T11:30') }, { start: at('2026-10-28T13:30'), end: at('2026-10-28T21:00') }, { start: at('2026-10-29T18:00'), end: at('2026-10-29T22:00') }, { start: at('2026-10-31T00:00'), end: at('2026-11-01T00:00') }];
  const plan = planCandidates(slots, free, { durationMinutes: 90 });
  // 13:00 overlaps a busy block (free only from 13:30); 10:00 groups both designers.
  assert.deepEqual(plan.map(item => item.start), ['2026-10-28T10:00+09:00', '2026-10-28T18:30+09:00', '2026-10-29T19:00+09:00', '2026-10-31T19:00+09:00']);
  assert.deepEqual(plan[0]!.items.map(item => item.bizItemId), ['A', 'B']);
  assert.equal(plan[0]!.calendarFreeUntil, '2026-10-28T11:30+09:00');
  // 10:00 + 90 minutes no longer fits once the free gap ends at 11:00.
  assert.ok(!planCandidates(slots, [{ ...free[0]!, end: at('2026-10-28T11:00') }, ...free.slice(1)], { durationMinutes: 90 }).some(item => item.time === '10:00'));
  const weekday = planCandidates(slots, free, { durationMinutes: 60, weekdays: [1, 2, 3, 4, 5], earliest: '18:00' });
  assert.deepEqual(weekday.map(item => item.start), ['2026-10-28T18:30+09:00', '2026-10-29T19:00+09:00']);
  const preferred = planCandidates(slots, null, { durationMinutes: 60, preferredTime: '13:00', limit: 2 });
  assert.deepEqual(preferred.map(item => item.start), ['2026-10-28T13:00+09:00', '2026-10-28T10:00+09:00']);
  assert.equal(preferred[0]!.calendarFreeUntil, null);
});

// ---- Calendar (synthetic ICS) ------------------------------------------------------------------
const ICS = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//synthetic//EN',
  'BEGIN:VTIMEZONE', 'TZID:Asia/Seoul', 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0900', 'TZOFFSETTO:+0900', 'END:STANDARD', 'END:VTIMEZONE',
  // Weekly Mon/Wed standup 10:00–11:00 KST, 6 occurrences, one cancelled by EXDATE and one moved by RECURRENCE-ID.
  'BEGIN:VEVENT', 'UID:standup', 'SUMMARY:Standup', 'DTSTART;TZID=Asia/Seoul:20261026T100000', 'DTEND;TZID=Asia/Seoul:20261026T110000',
  'RRULE:FREQ=WEEKLY;BYDAY=MO,WE;COUNT=6', 'EXDATE;TZID=Asia/Seoul:20261028T100000', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:standup', 'RECURRENCE-ID;TZID=Asia/Seoul:20261102T100000', 'DTSTART;TZID=Asia/Seoul:20261102T150000', 'DTEND;TZID=Asia/Seoul:20261102T160000', 'SUMMARY:Standup (moved)', 'END:VEVENT',
  // Floating-folded summary line and a UTC event: 2026-10-29 03:00Z = 12:00 KST.
  'BEGIN:VEVENT', 'UID:lunch', 'SUMMARY:Lunch with a', ' very long folded title', 'DTSTART:20261029T030000Z', 'DURATION:PT1H30M', 'END:VEVENT',
  // New York 08:00 EDT on Oct 30 = 21:00 KST.
  'BEGIN:VEVENT', 'UID:ny', 'DTSTART;TZID=America/New_York:20261030T080000', 'DTEND;TZID=America/New_York:20261030T090000', 'END:VEVENT',
  // All-day busy (opaque) and all-day free (transparent birthday).
  'BEGIN:VEVENT', 'UID:trip', 'DTSTART;VALUE=DATE:20261031', 'DTEND;VALUE=DATE:20261101', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:bday', 'DTSTART;VALUE=DATE:20261029', 'DTEND;VALUE=DATE:20261030', 'TRANSP:TRANSPARENT', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:gone', 'DTSTART;TZID=Asia/Seoul:20261029T180000', 'DTEND;TZID=Asia/Seoul:20261029T190000', 'STATUS:CANCELLED', 'END:VEVENT',
  // Monthly last Friday, until mid-December; and an unsupported BYSETPOS rule.
  'BEGIN:VEVENT', 'UID:review', 'DTSTART;TZID=Asia/Seoul:20260925T140000', 'DTEND;TZID=Asia/Seoul:20260925T150000', 'RRULE:FREQ=MONTHLY;BYDAY=-1FR;UNTIL=20261215T000000Z', 'END:VEVENT',
  'BEGIN:VEVENT', 'UID:odd', 'DTSTART;TZID=Asia/Seoul:20261026T200000', 'DTEND;TZID=Asia/Seoul:20261026T203000', 'RRULE:FREQ=MONTHLY;BYDAY=MO;BYSETPOS=1', 'BEGIN:VALARM', 'TRIGGER:-PT10M', 'END:VALARM', 'END:VEVENT',
  'END:VCALENDAR', '',
].join('\r\n');

test('ICS: RRULE subset, EXDATE, overrides, zones, all-day, transparency and cancellation', () => {
  const warnings = new Set<string>();
  const events = parseIcs(ICS, KST, warnings);
  assert.equal(events.find(event => event.uid === 'lunch')!.summary, 'Lunch with avery long folded title');
  const range = { start: at('2026-10-26T00:00'), end: at('2026-12-01T00:00') };
  const busy = busyIntervals(events, range, KST, warnings).map(item => `${localIso(item.start)}~${localIso(item.end).slice(11, 16)}`);
  assert.deepEqual(busy, [
    '2026-10-26T10:00+09:00~11:00', '2026-10-26T20:00+09:00~20:30', // standup #1, BYSETPOS rule: first occurrence only
    '2026-10-29T12:00+09:00~13:30', // UTC lunch; transparent birthday and cancelled 18:00 ignored
    '2026-10-30T14:00+09:00~15:00', // last Friday of October
    '2026-10-30T21:00+09:00~22:00', // New York event
    '2026-10-31T00:00+09:00~00:00', // all-day trip
    '2026-11-02T15:00+09:00~16:00', // moved standup (original 10:00 removed)
    '2026-11-04T10:00+09:00~11:00', '2026-11-09T10:00+09:00~11:00', '2026-11-11T10:00+09:00~11:00', // COUNT=6 counts the EXDATE'd 10-28 and the moved 11-02
    '2026-11-27T14:00+09:00~15:00', // last Friday of November (December's is after UNTIL)
  ]);
  assert.ok([...warnings].some(item => item.includes('BYSETPOS')));
});

test('free time: working hours, minimum gap and day filter', () => {
  const events = parseIcs(ICS, KST);
  const range = { start: at('2026-10-29T00:00'), end: at('2026-10-31T00:00') };
  const free = freeTime(busyIntervals(events, range, KST), range, { zone: KST, workingHours: { start: '09:00', end: '21:30' }, minMinutes: 60 })
    .map(item => `${localIso(item.start).slice(0, 16)}~${localIso(item.end).slice(11, 16)}`);
  assert.deepEqual(free, ['2026-10-29T09:00~12:00', '2026-10-29T13:30~21:30', '2026-10-30T09:00~14:00', '2026-10-30T15:00~21:00']);
  const weekdaysOnly = freeTime([], { start: at('2026-10-31T00:00'), end: at('2026-11-03T00:00') }, { zone: KST, workingHours: { start: '10:00', end: '12:00', days: [1, 2, 3, 4, 5] } });
  assert.deepEqual(weekdaysOnly.map(item => localIso(item.start)), ['2026-11-02T10:00+09:00']);
});

// ---- Screen guard & reserve flow ---------------------------------------------------------------
const screen = (url: string, text: string, buttons: string[] = [], patch: Partial<ScreenSnapshot> = {}): ScreenSnapshot => ({ url, text, buttons: buttons.map(label => ({ text: label, disabled: false, className: '' })), passwordField: false, keypad: false, frames: [], ...patch });
const ITEM_URL = 'https://m.booking.naver.com/booking/13/bizes/1735450/items/8085987?lang=ko&startDate=2026-10-29';
const ITEM_TEXT = '준오헤어 구로G밸리점 소이 디자이너 매장에서 시술 후 네이버페이로 결제 바로확정 10. 29. (목) 오전 11:00 시술 메뉴를 선택해 주세요 로그인';
const REQUEST_URL = 'https://m.booking.naver.com/booking/13/bizes/1735450/items/8085987/request';
const REQUEST_TEXT = '준오헤어 구로G밸리점 소이 디자이너 2026. 10. 29.(목) 오전 11:00 <소이>1:1맞춤 디자인커트 40,000원 예약자 홍길동 010-1234-5678 매장에서 결제하실 방법을 선택해주세요 현금, 카드로 사장님께 결제하기 요청사항';

test('screen guard: payment PIN, CAPTCHA, login and verification are human-only', () => {
  assert.equal(classifyScreen(screen(ITEM_URL, ITEM_TEXT, ['다음단계'])), null);
  assert.equal(classifyScreen(screen('https://nid.naver.com/nidlogin.login', '아이디 비밀번호 로그인', [], { passwordField: true }))?.kind, 'login');
  assert.equal(classifyScreen(screen('https://order.pay.naver.com/x', '결제'))?.kind, 'payment_pin');
  assert.equal(classifyScreen(screen(REQUEST_URL, '네이버페이 결제 비밀번호 6자리를 입력해주세요'))?.kind, 'payment_pin');
  assert.equal(classifyScreen(screen(REQUEST_URL, '결제', [], { keypad: true }))?.kind, 'payment_pin');
  assert.equal(classifyScreen(screen(REQUEST_URL, '결제', [], { frames: ['https://pay.naver.com/keypad'] }))?.kind, 'payment_pin');
  assert.equal(classifyScreen(screen('https://nid.naver.com/login', '자동입력 방지 문자를 입력해 주세요'))?.kind, 'captcha');
  assert.equal(classifyScreen(screen(REQUEST_URL, '본인인증 하러가기'))?.kind, 'verification');
  assert.equal(classifyScreen(screen(REQUEST_URL, '결제 비밀번호', [], { passwordField: true }))?.kind, 'payment_pin', 'PIN wins over login');
});

const PLAN: ReservePlan = { url: ITEM_URL, businessName: '준오헤어 구로G밸리점', serviceName: '준오헤어 구로G밸리점', itemName: '소이 디자이너', date: '2026-10-29', time: '11:00', menus: [{ category: '컷', name: '<소이>1:1맞춤 디자인커트' }], note: '앞머리는 길게', paymentMode: 'onsite', paymentLabel: '현장 결제', confirmation: 'instant' };
test('request screen verification catches every mismatched field', () => {
  assert.deepEqual(verifyRequestScreen(REQUEST_TEXT, PLAN), []);
  assert.equal(verifyRequestScreen(REQUEST_TEXT.replace('오전 11:00', '오전 11:30'), PLAN).length, 1);
  assert.equal(verifyRequestScreen(REQUEST_TEXT.replace('소이 디자이너', '훈 디자이너'), PLAN).length, 1);
  assert.equal(verifyRequestScreen(`${REQUEST_TEXT} 인원 2명`, PLAN).length, 1);
  assert.deepEqual(verifyRequestScreen(REQUEST_TEXT.replace('2026. 10. 29.(목) 오전 11:00', '10월 29일 (목) 11:00'), PLAN), []);
});

class FakeDriver implements BookingDriver {
  state = 'blank';
  clicks: string[] = [];
  notes: string[] = [];
  menus: string[] = [];
  constructor(private readonly flow: { afterNext?: ScreenSnapshot; request?: ScreenSnapshot; afterSubmit?: ScreenSnapshot; item?: ScreenSnapshot } = {}) {}
  readonly screens = (): Record<string, ScreenSnapshot> => ({
    item: this.flow.item ?? screen(ITEM_URL, ITEM_TEXT, ['예약하기', '다음단계']),
    next: this.flow.afterNext ?? this.flow.request ?? screen(REQUEST_URL, REQUEST_TEXT, ['동의하고 예약하기']),
    done: this.flow.afterSubmit ?? screen('https://m.booking.naver.com/my/bookings/987654321', '예약이 완료되었습니다 예약번호 1234567890'),
  });
  async goto() { this.state = 'item'; }
  async snapshot() { return this.screens()[this.state]!; }
  async click(text: string) { this.clicks.push(text); this.state = this.state === 'item' ? 'next' : 'done'; return true; }
  async selectMenu(_category: string, name: string) { this.menus.push(name); return true; }
  async fillNote(note: string) { this.notes.push(note); return true; }
  async chooseLabel() { return true; }
  async bookingLinks() { return []; }
  async settle() {}
  async loggedIn() { return true; }
}
const run = (driver: FakeDriver, plan = PLAN, dryRun = false) => reserveFlow(driver, plan, { dryRun, signal: new AbortController().signal });

test('reserve flow: dry run stops before the final click and reports it', async () => {
  const driver = new FakeDriver();
  const outcome = await run(driver, PLAN, true);
  assert.equal(outcome.status, 'dry_run');
  assert.equal(outcome.wouldClick, '동의하고 예약하기');
  assert.deepEqual(driver.clicks, ['다음단계']);
  assert.deepEqual(driver.menus, ['<소이>1:1맞춤 디자인커트']);
  assert.ok(!outcome.screen!.includes('010-1234-5678'), 'phone numbers are masked');
});

test('reserve flow: on-site payment completes and returns the reservation number', async () => {
  const driver = new FakeDriver();
  const outcome = await run(driver);
  assert.equal(outcome.status, 'reserved');
  assert.equal(outcome.reservationNumber, '1234567890');
  assert.equal(outcome.bookingId, '987654321');
  assert.deepEqual(driver.clicks, ['다음단계', '동의하고 예약하기']);
  assert.deepEqual(driver.notes, ['앞머리는 길게']);
});

test('reserve flow: payment PIN keypad is never filled and returns needs_human', async () => {
  const driver = new FakeDriver({ afterSubmit: screen('https://m.booking.naver.com/x', 'Npay 결제', [], { keypad: true }) });
  const outcome = await run(driver);
  assert.equal(outcome.status, 'needs_human');
  assert.equal(outcome.step, '결제 비밀번호는 실시간 화면에서 직접 입력');
  assert.deepEqual(driver.notes, ['앞머리는 길게'], 'only the request note was ever written');
});

test('reserve flow: prepayment, login, mismatch and unselected time all stop before the final click', async () => {
  const prepay = new FakeDriver({ request: screen(REQUEST_URL, `${REQUEST_TEXT} 예약금 10,000원`, ['동의하고 예약금 결제하기']) });
  const prepayOutcome = await run(prepay);
  assert.equal(prepayOutcome.status, 'needs_human');
  assert.equal(prepayOutcome.step, '결제는 실시간 화면에서 직접 진행');
  assert.deepEqual(prepay.clicks, ['다음단계']);

  const declared = new FakeDriver();
  assert.equal((await run(declared, { ...PLAN, paymentMode: 'prepay' })).status, 'needs_human');
  assert.deepEqual(declared.clicks, ['다음단계']);

  const login = new FakeDriver({ afterNext: screen('https://nid.naver.com/nidlogin.login?url=x', '로그인', [], { passwordField: true }) });
  const loginOutcome = await run(login);
  assert.equal(loginOutcome.status, 'needs_human');
  assert.equal(loginOutcome.step, '네이버 로그인');

  const mismatch = new FakeDriver({ request: screen(REQUEST_URL, REQUEST_TEXT.replace('오전 11:00', '오후 1:00'), ['동의하고 예약하기']) });
  const mismatchOutcome = await run(mismatch);
  assert.equal(mismatchOutcome.status, 'aborted');
  assert.equal(mismatchOutcome.mismatches?.length, 1);
  assert.deepEqual(mismatch.clicks, ['다음단계']);

  const gone = new FakeDriver({ item: screen(ITEM_URL, ITEM_TEXT.replace('오전 11:00', ''), ['다음단계']) });
  assert.equal((await run(gone)).step, 'date_time');
  assert.deepEqual(gone.clicks, []);
});

// ---- Service: tools, watches, calendar feeds ---------------------------------------------------
class MemoryVault implements SecretStorage {
  readonly values = new Map<string, unknown>();
  async get<T>(id: string): Promise<T | undefined> { return this.values.get(id) as T | undefined; }
  async set(id: string, value: unknown): Promise<void> { this.values.set(id, structuredClone(value)); }
  async delete(id: string): Promise<void> { this.values.delete(id); }
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(path.join(tmpdir(), 'my-bot-naver-'));
  const store = new Store(root), app = express(), vault = new MemoryVault();
  app.use(express.json());
  const submissions: { sessionId: string; text: string; options?: SubmitOptions }[] = [];
  const sources = new Map<string, SubmitOptions['source']>();
  let clock = NOW;
  const hourly: HourlyUnit[] = [unit('2026-10-28T10:00'), unit('2026-10-28T19:00', { unitBookingCount: 1 })];
  const graphql: Record<string, unknown> = {
    business: { businessId: '1735450', name: '준오헤어', serviceName: '준오헤어 구로G밸리점', businessTypeId: 13, bookingConfirmCode: 'CF01', placeId: '2099063621', addressJson: { roadAddr: '서울특별시 관악구 시흥대로 554, 2층' }, phoneInformationJson: null },
    bizItems: [{ bizItemId: '8085987', name: '소이 디자이너 ', desc: '레이어드컷', bizItemType: 'STANDARD', price: null, minMaxPrice: null, bookingConfirmCode: 'CF01', isOnsitePayment: false, paymentSettingJson: { paymentMoment: 'POST' }, isNPayUsed: true, isClosedBooking: false, bookingTimeUnitCode: 'RT01' }],
    businessPaymentSetting: { useImmediateChargingInPostPayment: false },
    holidaySchedules: [{ holidayType: 'PUBLIC', repetitionType: 'YEARLY', weekNumbers: [], weekdays: null }],
    holiday: {},
    option: [{ categoryId: 1, name: '컷', options: [{ optionId: 23268319, name: '<소이>1:1맞춤 디자인커트', price: 40000, normalPrice: null, isSoldOut: false }] }],
  };
  const requests: string[] = [];
  const fakeFetch: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://calendar.example/')) return new Response(ICS, { status: 200, headers: { 'content-type': 'text/calendar' } });
    const op = new URL(url).searchParams.get('opName')!;
    requests.push(op);
    assert.equal(JSON.parse(String(init?.body)).operationName, op);
    const data = op === 'hourlySchedule' ? { schedule: { bizItemSchedule: { hourly } } } : { [op]: graphql[op] };
    return new Response(JSON.stringify({ data }), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const drivers: FakeDriver[] = [];
  const context: FeatureContext = {
    app, store, tools: new Map(), promptTransforms: new Set(), beforeDeleteSession: new Set(), deletingSessions: new Set(),
    publish: (id, turn, payload) => store.append(id, turn, payload), changed() {}, submission: turnId => ({ source: sources.get(turnId) ?? 'user' }),
    onEvent: () => () => {}, isReady: () => true, isBusy: () => false,
    async submit(sessionId, text, options) { submissions.push({ sessionId, text, options }); return { turnId: `turn-${submissions.length}`, queued: false }; },
    async approve() { return false; }, async review(input) { return { approved: true, input: input.input }; },
  };
  const bot = store.create('claude', undefined, 'Synthetic Naver bot').session;
  const service = installNaverBooking(context, {
    vault, fetch: fakeFetch, autoPoll: false, now: () => clock,
    browser: async (_sessionId, _signal, work) => { const driver = new FakeDriver({ item: screen(ITEM_URL, ITEM_TEXT.replace('10. 29. (목) 오전 11:00', '10. 28. (수) 오전 10:00'), ['다음단계']), request: screen(REQUEST_URL, REQUEST_TEXT.replace('2026. 10. 29.(목) 오전 11:00', '2026. 10. 28.(수) 오전 10:00'), ['동의하고 예약하기']) }); drivers.push(driver); return work(driver); },
  });
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error instanceof FeatureError ? error.status : 500).json({ error: error.message }));
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(async () => {
    const closed = Promise.withResolvers<void>();
    listener.close(error => error ? closed.reject(error) : closed.resolve());
    await closed.promise; await service.close(); store.close(); await rm(root, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${(listener.address() as AddressInfo).port}`;
  const request = async (url: string, method = 'GET', body?: unknown) => {
    const response = await fetch(base + url, { method, headers: body ? { 'content-type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined });
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  };
  const call = async (name: string, input: Record<string, unknown>, turnId = 'turn-user') => {
    const result = await context.tools.get(name)!.execute(input, { sessionId: bot.id, turnId, signal: new AbortController().signal });
    return { isError: result.isError, value: JSON.parse((result.content[0] as { text: string }).text) as Record<string, unknown> };
  };
  return { bot, service, vault, hourly, graphql, requests, submissions, sources, drivers, request, call, tick: (ms: number) => { clock += ms; } };
}

test('tools: slots and reserve through the approval-shaped tool surface, refusing autonomous turns', async t => {
  const f = await fixture(t);
  const slots = await f.call('naver_booking_slots', { businessId: '1735450', from: '2026-10-28', to: '2026-10-28' });
  assert.deepEqual(slots.value.items, [{ bizItemId: '8085987', name: '소이 디자이너', days: ['2026-10-28(수) 10:00'] }]);
  const cached = f.requests.filter(op => op === 'hourlySchedule').length;
  await f.call('naver_booking_slots', { businessId: '1735450', from: '2026-10-28', to: '2026-10-28' });
  assert.equal(f.requests.filter(op => op === 'hourlySchedule').length, cached, 'slots are cached for 60 s');
  await assert.rejects(f.call('naver_booking_slots', { businessId: '1735450', from: '2026-10-28', to: '2026-11-20' }), /최대 14일/);

  const tool = f.call.bind(null, 'naver_booking_reserve');
  const input = { businessId: '1735450', item: '소이 디자이너', date: '2026-10-28', time: '10:00', menus: ['1:1맞춤 디자인커트'] };
  f.sources.set('turn-watch', 'routine');
  const refused = await tool(input, 'turn-watch');
  assert.equal(refused.isError, true);
  assert.equal(f.drivers.length, 0);
  assert.equal((await tool({ ...input, time: '19:00' })).value.step, 'unavailable');
  assert.equal((await tool({ ...input, menus: undefined })).value.step, 'menu_required');
  const reserved = await tool(input);
  assert.equal(reserved.value.status, 'reserved');
  assert.deepEqual(f.drivers.at(-1)!.menus, ['<소이>1:1맞춤 디자인커트']);
  assert.equal(f.drivers.at(-1)!.clicks.at(-1), '동의하고 예약하기');
});

test('watches: baseline first, then each newly opened slot is posted exactly once; never faster than 5 minutes', async t => {
  const f = await fixture(t);
  await assert.rejects(f.call('naver_booking_watch_create', { businessId: '1735450', intervalMinutes: 1 }), /최소 5분/);
  const watch = (await f.call('naver_booking_watch_create', { businessId: '1735450', days: 3, mode: 'ask', intervalMinutes: 5 })).value;
  await f.service.pollNow(watch.id as string);
  assert.equal(f.submissions.length, 0, 'slots open at creation are only the baseline');
  f.hourly.push(unit('2026-10-29T15:00'));
  f.tick(60_000);
  await f.service.pollNow();
  assert.equal(f.submissions.length, 0, 'not due yet');
  f.tick(5 * 60_000);
  await f.service.pollNow();
  assert.equal(f.submissions.length, 1);
  assert.match(f.submissions[0]!.text, /2026-10-29\(목\): 15:00/);
  assert.equal(f.submissions[0]!.options?.source, 'routine');
  assert.match(f.submissions[0]!.options?.modelInstructions ?? '', /Do NOT call naver_booking_reserve/);
  f.tick(5 * 60_000);
  await f.service.pollNow();
  assert.equal(f.submissions.length, 1, 'deduplicated');
  const listed = (await f.call('naver_booking_watch_list', {})).value.watches as { lastMatchCount: number }[];
  assert.equal(listed[0]!.lastMatchCount, 2);
  await f.call('naver_booking_watch_delete', { watchId: watch.id });
  assert.equal(((await f.call('naver_booking_watch_list', {})).value.watches as unknown[]).length, 0);
});

test('calendar feeds: URL only in the vault, free time and plan use it, removal deletes the secret', async t => {
  const f = await fixture(t);
  assert.equal((await f.request('/api/naver-booking/calendars', 'POST', { sessionId: f.bot.id, label: '개인', url: 'http://calendar.example/private.ics' })).status, 400);
  const added = await f.request('/api/naver-booking/calendars', 'POST', { sessionId: f.bot.id, label: '개인', url: 'webcal://calendar.example/private/basic.ics' });
  assert.equal(added.status, 201);
  const feed = added.body.feed as { id: string; host: string; eventCount: number };
  assert.equal(feed.host, 'calendar.example');
  assert.ok(!JSON.stringify(added.body).includes('/private/basic.ics'), 'the private URL never leaves the vault');
  assert.deepEqual(f.vault.values.get(`naver-booking-ics-${feed.id}`), { url: 'https://calendar.example/private/basic.ics' });
  const free = await f.call('calendar_free_time', { from: '2026-10-29', to: '2026-10-29', workingHours: { start: '09:00', end: '21:30' }, minDurationMinutes: 60 });
  assert.deepEqual((free.value.free as { start: string }[]).map(item => item.start), ['2026-10-29T09:00+09:00', '2026-10-29T13:30+09:00']);
  f.hourly.push(unit('2026-10-29T12:30'), unit('2026-10-29T14:00'));
  const plan = await f.call('naver_booking_plan', { businessId: '1735450', from: '2026-10-29', to: '2026-10-29', durationMinutes: 60 });
  assert.deepEqual((plan.value.candidates as { start: string }[]).map(item => item.start), ['2026-10-29T14:00+09:00'], '12:30 collides with lunch');
  assert.equal((await f.request(`/api/naver-booking/calendars/${feed.id}`, 'DELETE')).status, 200);
  assert.equal(f.vault.values.size, 0);
});
