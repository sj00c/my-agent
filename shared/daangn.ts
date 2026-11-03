/** Daangn (당근마켓) listings, keyword watches and chat shapes shared by server tools and the panel. */

/** Watches never poll faster than this; manual "poll now" obeys the same floor. */
export const DAANGN_MIN_INTERVAL_MINUTES = 5;
export const DAANGN_MAX_INTERVAL_MINUTES = 24 * 60;

export type DaangnStatus = 'on_sale' | 'reserved' | 'sold' | 'unknown';

export interface DaangnRegion { id: number; name: string; fullName: string }

export interface DaangnListing {
  id: string;
  title: string;
  /** Won; null when the seller left the price empty. 0 means 나눔 (free). */
  price: number | null;
  region: string;
  createdAt: string | null;
  /** Last 끌올 (bump) time; equals createdAt for never-bumped listings. */
  boostedAt: string | null;
  boosted: boolean;
  url: string;
  thumbnail: string | null;
  /** Straight-line distance from the searched region's center, when both coordinates are known. */
  distanceKm: number | null;
  status: DaangnStatus;
  instantBuy: boolean;
}

export interface DaangnSeller {
  nickname: string;
  /** 매너온도 (°C) when the profile is public. */
  mannerTemperature: number | null;
  profileUrl: string | null;
  region: string | null;
}

export interface DaangnListingDetail extends DaangnListing {
  description: string;
  images: string[];
  category: string | null;
  seller: DaangnSeller | null;
  favorites: number | null;
  chats: number | null;
  views: number | null;
}

export interface DaangnSearchResult { query: string; region: DaangnRegion | null; total: number; listings: DaangnListing[] }

export interface DaangnWatch {
  id: string;
  sessionId: string;
  query: string;
  region: DaangnRegion | null;
  /** Listings farther than this from the region center are skipped; null = no distance limit. */
  radiusKm: number | null;
  minPrice: number | null;
  maxPrice: number | null;
  excludeWords: string[];
  onlyOnSale: boolean;
  intervalMinutes: number;
  enabled: boolean;
  status: 'idle' | 'polling' | 'error';
  lastError: string | null;
  lastPolledAt: string | null;
  nextPollAt: string | null;
  matchCount: number;
  createdAt: string;
}

export interface DaangnWatchMatch {
  watchId: string;
  listingId: string;
  title: string;
  price: number | null;
  region: string;
  url: string;
  thumbnail: string | null;
  foundAt: string;
  /** False for listings recorded silently when the watch was created (baseline). */
  notified: boolean;
}

export interface DaangnSettings { profileUrl: string | null }

/** Result of a browser step that only the human can complete (QR login, CAPTCHA, phone verification). */
export interface DaangnNeedsHuman { status: 'needs_human'; step: string; instructions: string }
