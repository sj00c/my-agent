import { FeatureError } from './feature-context.js';

/** Exact origin equality; any parse failure (about:blank, data:, chrome:) is a mismatch. */
export function sameOrigin(approved: string, url: string): boolean {
  try { return new URL(url).origin === approved; } catch { return false; }
}
/** Frames eligible for filling: the top-level page must match, and only frames whose own origin matches are filled. */
export function fillableFrames<T extends { url: string }>(approved: string, top: string, frames: T[]): T[] {
  if (!sameOrigin(approved, top)) throw new FeatureError(409, '현재 탭의 출처가 승인한 출처와 다릅니다. 입력하지 않았습니다.');
  return frames.filter(frame => sameOrigin(approved, frame.url));
}

/** True while a tagged sensitive field in this frame still holds a value. */
export const secretsInPage = new Function("return [...document.querySelectorAll('[data-mybot-secret-filled]')].some(element => 'value' in element && element.value);") as () => boolean;
