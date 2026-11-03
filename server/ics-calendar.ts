/**
 * Private iCalendar (ICS) feeds → busy intervals → free time.
 * No vetted RRULE library is installed, so this implements a bounded RFC 5545 subset:
 * FREQ=DAILY|WEEKLY|MONTHLY|YEARLY with INTERVAL, COUNT, UNTIL, BYDAY (incl. ordinals like 1MO/-1FR),
 * BYMONTHDAY, BYMONTH and WKST, plus EXDATE, RDATE, RECURRENCE-ID overrides, STATUS:CANCELLED and
 * TRANSP:TRANSPARENT. Other rule parts (BYSETPOS, BYWEEKNO, BYYEARDAY, BYHOUR, …) are reported as
 * warnings and only the first occurrence of such an event is used.
 */

export interface Interval { start: number; end: number }
export interface WorkingHours { start: string; end: string; /** 0=Sun … 6=Sat; omitted = every day. */ days?: number[] }
export interface Wall { y: number; m: number; d: number; h: number; mi: number; s: number }
interface DateValue { wall: Wall; zone: string; dateOnly: boolean }
interface Duration { days: number; seconds: number }
export interface IcsEvent {
  uid: string; summary: string; start: DateValue; end?: DateValue; duration?: Duration;
  rrule?: Record<string, string>; exdates: DateValue[]; rdates: DateValue[]; recurrenceId?: DateValue;
  cancelled: boolean; transparent: boolean;
}

export const DEFAULT_ZONE = 'Asia/Seoul';
const DAY = 86_400_000;
const MAX_TEXT = 10 * 1024 * 1024;
const MAX_EVENTS = 20_000;
const MAX_PERIODS = 60_000;
const WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const KOREAN_WEEKDAYS = ['일', '월', '화', '수', '목', '금', '토'];
const SUPPORTED_RULE_PARTS = new Set(['FREQ', 'INTERVAL', 'COUNT', 'UNTIL', 'BYDAY', 'BYMONTHDAY', 'BYMONTH', 'WKST']);
/** Outlook/Exchange feeds use Windows zone names; map the common ones, everything else must be IANA. */
const WINDOWS_ZONES: Record<string, string> = {
  'Korea Standard Time': 'Asia/Seoul', 'Tokyo Standard Time': 'Asia/Tokyo', 'China Standard Time': 'Asia/Shanghai', 'Singapore Standard Time': 'Asia/Singapore',
  'UTC': 'UTC', 'GMT Standard Time': 'Europe/London', 'W. Europe Standard Time': 'Europe/Berlin', 'Romance Standard Time': 'Europe/Paris',
  'Pacific Standard Time': 'America/Los_Angeles', 'Mountain Standard Time': 'America/Denver', 'Central Standard Time': 'America/Chicago', 'Eastern Standard Time': 'America/New_York',
};

// ---- Zones -------------------------------------------------------------------------------------
const formatters = new Map<string, Intl.DateTimeFormat>();
function formatter(zone: string): Intl.DateTimeFormat {
  let value = formatters.get(zone);
  if (!value) {
    value = new Intl.DateTimeFormat('en-US', { timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
    formatters.set(zone, value);
  }
  return value;
}
/** IANA zone name, a mapped Windows zone name, or null when unknown. */
export function resolveZone(name: string): string | null {
  const trimmed = name.replace(/^"|"$/g, '').trim();
  const candidates = [WINDOWS_ZONES[trimmed], trimmed, trimmed.split('/').slice(-2).join('/'), trimmed.split('/').slice(-3).join('/')];
  for (const candidate of candidates) {
    if (!candidate) continue;
    try { formatter(candidate); return candidate; } catch { /* Try the next spelling. */ }
  }
  return null;
}
export function zoneWall(epoch: number, zone: string): Wall {
  const parts: Record<string, number> = {};
  for (const part of formatter(zone).formatToParts(new Date(epoch))) if (part.type !== 'literal') parts[part.type] = Number(part.value);
  return { y: parts.year!, m: parts.month!, d: parts.day!, h: parts.hour! % 24, mi: parts.minute!, s: parts.second! };
}
const utcOf = (w: Wall) => Date.UTC(w.y, w.m - 1, w.d, w.h, w.mi, w.s);
function offset(epoch: number, zone: string): number { return utcOf(zoneWall(epoch, zone)) - Math.floor(epoch / 1000) * 1000; }
/** Local wall-clock time in `zone` → epoch ms (DST gaps resolve forward, overlaps to the first instant). */
export function wallToEpoch(w: Wall, zone: string): number {
  const guess = utcOf(w);
  if (zone === 'UTC') return guess;
  let epoch = guess - offset(guess, zone);
  const second = guess - offset(epoch, zone);
  if (second !== epoch) epoch = Math.min(epoch, second);
  return epoch;
}
const pad = (value: number, size = 2) => String(value).padStart(size, '0');
export const dateKey = (w: Pick<Wall, 'y' | 'm' | 'd'>) => `${w.y}-${pad(w.m)}-${pad(w.d)}`;
export const timeKey = (w: Pick<Wall, 'h' | 'mi'>) => `${pad(w.h)}:${pad(w.mi)}`;
export const koreanWeekday = (w: Pick<Wall, 'y' | 'm' | 'd'>) => KOREAN_WEEKDAYS[weekday(w)]!;
/** `2026-10-29T11:00+09:00` in the given zone. */
export function localIso(epoch: number, zone = DEFAULT_ZONE): string {
  const w = zoneWall(epoch, zone), minutes = Math.round(offset(epoch, zone) / 60_000);
  const sign = minutes < 0 ? '-' : '+', abs = Math.abs(minutes);
  return `${dateKey(w)}T${timeKey(w)}${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`;
}

// ---- Calendar arithmetic -----------------------------------------------------------------------
function addDays<T extends Wall>(w: T, days: number): T {
  const date = new Date(Date.UTC(w.y, w.m - 1, w.d + days));
  return { ...w, y: date.getUTCFullYear(), m: date.getUTCMonth() + 1, d: date.getUTCDate() };
}
function weekday(w: Pick<Wall, 'y' | 'm' | 'd'>): number { return new Date(Date.UTC(w.y, w.m - 1, w.d)).getUTCDay(); }
const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();
const dayNumber = (w: Pick<Wall, 'y' | 'm' | 'd'>) => Math.floor(Date.UTC(w.y, w.m - 1, w.d) / DAY);
const compactDate = (w: Pick<Wall, 'y' | 'm' | 'd'>) => `${w.y}${pad(w.m)}${pad(w.d)}`;

/** `YYYY-MM-DD` (start of day; `endOfDay` → start of the next day), `YYYY-MM-DDTHH:MM` local, or ISO with offset. */
export function parseWhen(value: unknown, zone: string, endOfDay = false): number {
  if (typeof value !== 'string') throw new TypeError('날짜는 YYYY-MM-DD 또는 ISO 8601 문자열이어야 합니다.');
  const text = value.trim();
  const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (date) {
    const wall = { y: Number(date[1]), m: Number(date[2]), d: Number(date[3]), h: 0, mi: 0, s: 0 };
    if (wall.m < 1 || wall.m > 12 || wall.d < 1 || wall.d > daysInMonth(wall.y, wall.m)) throw new TypeError(`올바르지 않은 날짜: ${text}`);
    return wallToEpoch(endOfDay ? addDays(wall, 1) : wall, zone);
  }
  const local = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (local) return wallToEpoch({ y: Number(local[1]), m: Number(local[2]), d: Number(local[3]), h: Number(local[4]), mi: Number(local[5]), s: Number(local[6] ?? 0) }, zone);
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/.test(text)) return Date.parse(text);
  throw new TypeError(`날짜 형식을 알 수 없습니다: ${text}`);
}
export function parseClock(value: string): number {
  const match = /^(\d{1,2}):(\d{2})$/.exec(value.trim());
  if (!match || Number(match[1]) > 24 || Number(match[2]) > 59 || (Number(match[1]) === 24 && Number(match[2]) !== 0)) throw new TypeError(`시간은 HH:MM 형식이어야 합니다: ${value}`);
  return Number(match[1]) * 60 + Number(match[2]);
}

// ---- Parsing -----------------------------------------------------------------------------------
interface Property { name: string; params: Record<string, string>; value: string }
function parseProperty(line: string): Property | null {
  let quoted = false, split = -1;
  for (let index = 0; index < line.length; index++) {
    const char = line[index];
    if (char === '"') quoted = !quoted;
    else if (char === ':' && !quoted) { split = index; break; }
  }
  if (split < 1) return null;
  const head = line.slice(0, split), value = line.slice(split + 1);
  const parts: string[] = [];
  let current = ''; quoted = false;
  for (const char of head) {
    if (char === '"') quoted = !quoted;
    if (char === ';' && !quoted) { parts.push(current); current = ''; } else current += char;
  }
  parts.push(current);
  const params: Record<string, string> = {};
  for (const part of parts.slice(1)) { const eq = part.indexOf('='); if (eq > 0) params[part.slice(0, eq).toUpperCase()] = part.slice(eq + 1).replace(/^"|"$/g, ''); }
  return { name: parts[0]!.toUpperCase(), params, value };
}
const unescapeText = (value: string) => value.replace(/\\([nN,;\\])/g, (_, char: string) => char.toLowerCase() === 'n' ? '\n' : char);

function parseDateValue(raw: string, params: Record<string, string>, defaultZone: string, warnings: Set<string>): DateValue | null {
  const value = raw.trim();
  const dateOnly = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  if (dateOnly || params.VALUE === 'DATE') {
    if (!dateOnly) return null;
    return { wall: { y: Number(dateOnly[1]), m: Number(dateOnly[2]), d: Number(dateOnly[3]), h: 0, mi: 0, s: 0 }, zone: defaultZone, dateOnly: true };
  }
  const match = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value);
  if (!match) return null;
  let zone = defaultZone;
  if (match[7]) zone = 'UTC';
  else if (params.TZID) {
    const resolved = resolveZone(params.TZID);
    if (resolved) zone = resolved; else warnings.add(`알 수 없는 시간대 "${params.TZID.slice(0, 60)}" → ${defaultZone}로 처리`);
  }
  return { wall: { y: Number(match[1]), m: Number(match[2]), d: Number(match[3]), h: Number(match[4]), mi: Number(match[5]), s: Number(match[6]) }, zone, dateOnly: false };
}
function parseDuration(value: string): Duration | null {
  const match = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(value.trim());
  if (!match || match[1] === '-') return null;
  return { days: Number(match[2] ?? 0) * 7 + Number(match[3] ?? 0), seconds: Number(match[4] ?? 0) * 3600 + Number(match[5] ?? 0) * 60 + Number(match[6] ?? 0) };
}

/** Parses VEVENTs from one ICS document. Floating times and all-day dates use `defaultZone`. */
export function parseIcs(text: string, defaultZone = DEFAULT_ZONE, warnings = new Set<string>()): IcsEvent[] {
  if (text.length > MAX_TEXT) throw new RangeError('캘린더 파일이 너무 큽니다(최대 10MB).');
  if (!/BEGIN:VCALENDAR/i.test(text)) throw new TypeError('iCalendar(ICS) 형식이 아닙니다.');
  const lines = text.replace(/\r?\n[ \t]/g, '').split(/\r?\n/);
  const events: IcsEvent[] = [];
  const stack: string[] = [];
  let current: IcsEvent | null = null;
  for (const line of lines) {
    if (!line) continue;
    const property = parseProperty(line);
    if (!property) continue;
    if (property.name === 'BEGIN') {
      const kind = property.value.trim().toUpperCase();
      stack.push(kind);
      if (kind === 'VEVENT' && stack.length === 2) current = { uid: '', summary: '', start: undefined as unknown as DateValue, exdates: [], rdates: [], cancelled: false, transparent: false };
      continue;
    }
    if (property.name === 'END') {
      const kind = stack.pop();
      if (kind === 'VEVENT' && current && stack.length === 1) {
        if (current.start) events.push(current);
        if (events.length > MAX_EVENTS) throw new RangeError('캘린더 일정이 너무 많습니다(최대 20,000개).');
        current = null;
      }
      continue;
    }
    // Only direct VEVENT properties; nested VALARM etc. are ignored.
    if (!current || stack.at(-1) !== 'VEVENT') continue;
    const { name, params, value } = property;
    if (name === 'UID') current.uid = value.trim();
    else if (name === 'SUMMARY') current.summary = unescapeText(value).slice(0, 200);
    else if (name === 'DTSTART') current.start = parseDateValue(value, params, defaultZone, warnings) ?? current.start;
    else if (name === 'DTEND') current.end = parseDateValue(value, params, defaultZone, warnings) ?? undefined;
    else if (name === 'DURATION') current.duration = parseDuration(value) ?? undefined;
    else if (name === 'STATUS') current.cancelled = value.trim().toUpperCase() === 'CANCELLED';
    else if (name === 'TRANSP') current.transparent = value.trim().toUpperCase() === 'TRANSPARENT';
    else if (name === 'RECURRENCE-ID') current.recurrenceId = parseDateValue(value, params, defaultZone, warnings) ?? undefined;
    else if (name === 'RRULE') current.rrule = Object.fromEntries(value.split(';').map(part => part.split('=')).filter(pair => pair.length === 2 && pair[0]).map(([key, item]) => [key!.toUpperCase(), item!.toUpperCase()]));
    else if (name === 'EXDATE' || name === 'RDATE') {
      if (params.VALUE === 'PERIOD') { warnings.add('RDATE PERIOD 값은 지원하지 않습니다.'); continue; }
      for (const item of value.split(',')) { const parsed = parseDateValue(item, params, defaultZone, warnings); if (parsed) (name === 'EXDATE' ? current.exdates : current.rdates).push(parsed); }
    }
  }
  return events;
}

// ---- Recurrence expansion ----------------------------------------------------------------------
interface ByDay { n: number | null; wd: number }
function monthDays(y: number, m: number, byMonthDay: number[] | null, byDay: ByDay[] | null, fallbackDay: number): number[] {
  const count = daysInMonth(y, m);
  let days: number[];
  if (byMonthDay) days = byMonthDay.map(n => n > 0 ? n : count + n + 1).filter(n => n >= 1 && n <= count);
  else if (byDay) {
    days = [];
    for (const item of byDay) {
      const matches: number[] = [];
      for (let day = 1; day <= count; day++) if (weekday({ y, m, d: day }) === item.wd) matches.push(day);
      if (item.n === null) days.push(...matches);
      else { const pick = item.n > 0 ? matches[item.n - 1] : matches[matches.length + item.n]; if (pick) days.push(pick); }
    }
  } else days = fallbackDay <= count ? [fallbackDay] : [];
  if (byMonthDay && byDay) days = days.filter(day => byDay.some(item => item.wd === weekday({ y, m, d: day })));
  return [...new Set(days)].sort((a, b) => a - b);
}
const toEpoch = (value: DateValue, defaultZone: string) => wallToEpoch(value.wall, value.dateOnly ? defaultZone : value.zone);

/** Occurrence start walls (in the event's zone) from DTSTART until `rangeEnd`, honouring COUNT/UNTIL. */
function expandRule(event: IcsEvent, rangeEnd: number, defaultZone: string, warnings: Set<string>): Wall[] {
  const rule = event.rrule!, start = event.start, zone = start.dateOnly ? defaultZone : start.zone;
  const label = event.summary ? `"${event.summary.slice(0, 40)}"` : '반복 일정';
  const unsupported = Object.keys(rule).filter(key => !SUPPORTED_RULE_PARTS.has(key));
  const freq = rule.FREQ ?? '';
  if (unsupported.length || !['DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'].includes(freq)) {
    warnings.add(`${label}: RRULE ${unsupported.length ? unsupported.join(',') : `FREQ=${freq}`} 미지원 → 첫 회만 반영`);
    return [start.wall];
  }
  const interval = Math.max(1, Number.parseInt(rule.INTERVAL ?? '1', 10) || 1);
  const count = rule.COUNT ? Math.max(0, Number.parseInt(rule.COUNT, 10) || 0) : null;
  let until: number | null = null;
  if (rule.UNTIL) {
    const parsed = parseDateValue(rule.UNTIL, {}, zone, warnings);
    if (parsed) until = parsed.dateOnly ? wallToEpoch(addDays(parsed.wall, 1), zone) - 1 : wallToEpoch(parsed.wall, parsed.zone);
  }
  const byDay = rule.BYDAY ? rule.BYDAY.split(',').map(item => /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(item)).filter((match): match is RegExpExecArray => !!match).map(match => ({ n: match[1] ? Number(match[1]) : null, wd: WEEKDAYS.indexOf(match[2]!) })) : null;
  const byMonthDay = rule.BYMONTHDAY ? rule.BYMONTHDAY.split(',').map(Number).filter(n => Number.isInteger(n) && n !== 0 && Math.abs(n) <= 31) : null;
  const byMonth = rule.BYMONTH ? rule.BYMONTH.split(',').map(Number).filter(n => Number.isInteger(n) && n >= 1 && n <= 12) : null;
  const wkst = Math.max(0, WEEKDAYS.indexOf(rule.WKST ?? 'MO'));
  const base = start.wall, startDay = dayNumber(base);
  const result: Wall[] = [];
  let emitted = 0;
  for (let period = 0; period < MAX_PERIODS; period++) {
    let candidates: Wall[] = [];
    if (freq === 'DAILY') candidates = [addDays(base, period * interval)];
    else if (freq === 'WEEKLY') {
      const weekStart = addDays(base, -((weekday(base) - wkst + 7) % 7) + period * interval * 7);
      const wanted = byDay ? byDay.map(item => item.wd) : [weekday(base)];
      for (let index = 0; index < 7; index++) { const day = addDays(weekStart, index); if (wanted.includes(weekday(day))) candidates.push(day); }
    } else if (freq === 'MONTHLY') {
      const months = base.m - 1 + period * interval, y = base.y + Math.floor(months / 12), m = (months % 12) + 1;
      candidates = monthDays(y, m, byMonthDay, byDay, base.d).map(d => ({ ...base, y, m, d }));
    } else {
      const y = base.y + period * interval;
      for (const m of byMonth ?? [base.m]) candidates.push(...monthDays(y, m, byMonthDay, byDay, base.d).map(d => ({ ...base, y, m, d })));
    }
    if (byMonth && freq !== 'YEARLY') candidates = candidates.filter(day => byMonth.includes(day.m));
    if (byMonthDay && (freq === 'DAILY' || freq === 'WEEKLY')) candidates = candidates.filter(day => byMonthDay.some(n => (n > 0 ? n : daysInMonth(day.y, day.m) + n + 1) === day.d));
    if (byDay && freq === 'DAILY') candidates = candidates.filter(day => byDay.some(item => item.wd === weekday(day)));
    candidates.sort((a, b) => dayNumber(a) - dayNumber(b));
    let beyond = false;
    for (const day of candidates) {
      if (dayNumber(day) < startDay) continue;
      const epoch = wallToEpoch(day, zone);
      if (until !== null && epoch > until) return result;
      emitted++;
      if (count !== null && emitted > count) return result;
      if (epoch > rangeEnd) { beyond = true; break; }
      result.push(day);
    }
    if (beyond) return result;
    // A period entirely after the range: later periods only move further away.
    const periodProbe = freq === 'DAILY' ? addDays(base, period * interval) : freq === 'WEEKLY' ? addDays(base, period * interval * 7 - 7) : null;
    if (periodProbe && wallToEpoch(periodProbe, zone) > rangeEnd) return result;
    if ((freq === 'MONTHLY' || freq === 'YEARLY') && !candidates.length) {
      const months = base.m - 1 + period * interval * (freq === 'MONTHLY' ? 1 : 12);
      if (wallToEpoch({ ...base, y: base.y + Math.floor(months / 12), m: (months % 12) + 1, d: 1 }, zone) > rangeEnd) return result;
    }
  }
  warnings.add(`${label}: 반복 횟수 한도에 도달해 일부만 반영`);
  return result;
}

/** Busy intervals overlapping `range` (merged, sorted). Cancelled and transparent ("free") events are ignored. */
export function busyIntervals(events: IcsEvent[], range: Interval, defaultZone = DEFAULT_ZONE, warnings = new Set<string>()): Interval[] {
  const overrides = new Map<string, IcsEvent[]>();
  for (const event of events) if (event.recurrenceId) { const list = overrides.get(event.uid) ?? []; list.push(event); overrides.set(event.uid, list); }
  const busy: Interval[] = [];
  const add = (start: number, end: number) => { if (end > range.start && start < range.end && end > start) busy.push({ start, end }); };
  const span = (event: IcsEvent): { days: number; ms: number } => {
    if (event.start.dateOnly) {
      if (event.end?.dateOnly) return { days: Math.max(1, dayNumber(event.end.wall) - dayNumber(event.start.wall)), ms: 0 };
      if (event.duration) return { days: Math.max(1, event.duration.days + (event.duration.seconds ? 1 : 0)), ms: 0 };
      return { days: 1, ms: 0 };
    }
    if (event.end) return { days: 0, ms: Math.max(0, toEpoch(event.end, defaultZone) - toEpoch(event.start, defaultZone)) };
    if (event.duration) return { days: 0, ms: event.duration.days * DAY + event.duration.seconds * 1000 };
    return { days: 0, ms: 0 };
  };
  const place = (event: IcsEvent, wall: Wall) => {
    const length = span(event);
    if (event.start.dateOnly) add(wallToEpoch({ ...wall, h: 0, mi: 0, s: 0 }, defaultZone), wallToEpoch(addDays({ ...wall, h: 0, mi: 0, s: 0 }, length.days), defaultZone));
    else { const start = wallToEpoch(wall, event.start.zone); add(start, start + length.ms); }
  };
  for (const event of events) {
    if (event.recurrenceId) { if (!event.cancelled && !event.transparent) place(event, event.start.wall); continue; }
    if (event.cancelled || event.transparent) continue;
    if (!event.rrule) { place(event, event.start.wall); for (const extra of event.rdates) place(event, extra.wall); continue; }
    const longest = Math.max(span(event).days * DAY, span(event).ms, DAY);
    if (toEpoch(event.start, defaultZone) > range.end) continue;
    // All-day EXDATE/RECURRENCE-ID values remove every occurrence on that date; timed ones remove the exact instant.
    const excluded = new Set<string>();
    const keyOf = (value: DateValue) => value.dateOnly || event.start.dateOnly ? `d${compactDate(value.wall)}` : `t${toEpoch(value, defaultZone)}`;
    for (const value of event.exdates) excluded.add(keyOf(value));
    for (const value of overrides.get(event.uid) ?? []) excluded.add(keyOf(value.recurrenceId!));
    const walls = expandRule(event, range.end, defaultZone, warnings);
    for (const extra of event.rdates) walls.push(extra.zone === event.start.zone || extra.dateOnly ? extra.wall : zoneWall(toEpoch(extra, defaultZone), event.start.zone));
    for (const wall of walls) {
      const start = wallToEpoch(wall, event.start.dateOnly ? defaultZone : event.start.zone);
      if (excluded.has(`d${compactDate(wall)}`) || excluded.has(`t${start}`)) continue;
      if (start + longest < range.start) continue;
      place(event, wall);
    }
  }
  return mergeIntervals(busy);
}

export function mergeIntervals(intervals: Interval[]): Interval[] {
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const merged: Interval[] = [];
  for (const item of sorted) {
    const last = merged.at(-1);
    if (last && item.start <= last.end) last.end = Math.max(last.end, item.end);
    else merged.push({ ...item });
  }
  return merged;
}

/** Free intervals within working hours (local `zone`) that are at least `minMinutes` long. */
export function freeTime(busy: Interval[], range: Interval, options: { zone?: string; workingHours?: WorkingHours; minMinutes?: number } = {}): Interval[] {
  const zone = options.zone ?? DEFAULT_ZONE, hours = options.workingHours ?? { start: '09:00', end: '21:00' };
  const open = parseClock(hours.start), close = parseClock(hours.end), minimum = Math.max(1, options.minMinutes ?? 30) * 60_000;
  if (close <= open) throw new RangeError('근무 시간의 종료가 시작보다 늦어야 합니다.');
  const merged = mergeIntervals(busy), result: Interval[] = [];
  const first = zoneWall(range.start, zone), last = zoneWall(range.end, zone);
  for (let day = { ...first, h: 0, mi: 0, s: 0 }; dayNumber(day) <= dayNumber(last); day = addDays(day, 1)) {
    if (hours.days && !hours.days.includes(weekday(day))) continue;
    let cursor = Math.max(range.start, wallToEpoch({ ...day, h: Math.floor(open / 60), mi: open % 60 }, zone));
    const end = Math.min(range.end, close === 1440 ? wallToEpoch(addDays(day, 1), zone) : wallToEpoch({ ...day, h: Math.floor(close / 60), mi: close % 60 }, zone));
    for (const block of merged) {
      if (block.end <= cursor || block.start >= end) continue;
      if (block.start - cursor >= minimum) result.push({ start: cursor, end: block.start });
      cursor = Math.max(cursor, block.end);
    }
    if (end - cursor >= minimum) result.push({ start: cursor, end });
  }
  return result;
}
