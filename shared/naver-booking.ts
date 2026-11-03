/** Naver Booking (네이버 예약) and private calendar-feed shapes shared by the server and the plugins panel. */

/** onsite: pay at the shop (cash/card/Naver Pay after service) · prepay/deposit/post_charge: payment at booking time (human only). */
export type NaverPaymentMode = 'onsite' | 'prepay' | 'deposit' | 'post_charge' | 'unknown';
export type NaverConfirmation = 'instant' | 'request' | 'unknown';

export interface NaverBookingItem {
  bizItemId: string;
  name: string;
  desc: string;
  type: string;
  price: { min: number | null; max: number | null };
  paymentMode: NaverPaymentMode;
  paymentLabel: string;
  confirmation: NaverConfirmation;
  closed: boolean;
  /** RT00/RT01/… hourly units are supported for slots; RT03 (daily) is not. */
  timeUnit: string;
  bookingUrl: string;
  /** Item holiday rules as published by Naver, e.g. "PUBLIC YEARLY", "REGULAR WEEKLY TUE". */
  holidayRules: string[];
}

export interface NaverBusiness {
  businessId: string;
  businessTypeId: number;
  placeId: string | null;
  name: string;
  address: string;
  phone: string | null;
  confirmation: NaverConfirmation;
  bookingUrl: string;
}

export interface NaverMenuOption { optionId: string; name: string; price: number | null; normalPrice: number | null; soldOut: boolean }
export interface NaverMenuCategory { categoryId: string; name: string; options: NaverMenuOption[] }

export interface NaverLookup {
  business: NaverBusiness;
  items: NaverBookingItem[];
  /** Present when one item was selected (from the URL or `bizItemId`). */
  selectedItemId?: string;
  menus?: NaverMenuCategory[];
}

export interface NaverDaySlots { date: string; weekday: string; times: string[] }
export interface NaverItemSlots { bizItemId: string; name: string; days: NaverDaySlots[]; note?: string }
export interface NaverSlotsResult {
  businessId: string;
  businessName: string;
  from: string;
  to: string;
  items: NaverItemSlots[];
  excludedHolidays: string[];
  fetchedAt: string;
}

export interface CalendarFeedInfo {
  id: string;
  sessionId: string;
  label: string;
  /** Only the host is shown; the private feed URL stays in Keychain. */
  host: string;
  createdAt: string;
  lastFetchedAt: string | null;
  lastError: string | null;
  eventCount: number | null;
}

export interface NaverWatchConstraints {
  /** 0=Sun … 6=Sat */
  weekdays?: number[];
  earliest?: string;
  latest?: string;
  durationMinutes?: number;
  useCalendar?: boolean;
}
export interface NaverWatchInfo {
  id: string;
  sessionId: string;
  businessId: string;
  businessName: string;
  bizItemIds: string[];
  itemNames: string[];
  window: { from?: string; to?: string; days?: number };
  constraints: NaverWatchConstraints;
  mode: 'notify' | 'ask';
  intervalMinutes: number;
  enabled: boolean;
  lastCheckedAt: string | null;
  lastError: string | null;
  lastMatchCount: number | null;
  nextCheckAt: string | null;
  createdAt: string;
}

export interface NaverLoginStatus { loggedIn: boolean | null; detail: string }
