import type { Response } from 'express';

/**
 * Writes one SSE frame. A slow client is ended (it replays from its durable cursor),
 * and a response already ended stays in its set until the request closes, so it is skipped:
 * writing after end emits an unhandled 'error' that takes the whole server down.
 */
export function sseWrite(response: Response, frame: string): void {
  if (response.writableEnded || response.destroyed) return;
  if (!response.write(frame)) response.end();
}

export function sseOpen(response: Response): void {
  response.on('error', () => { if (!response.destroyed) response.destroy(); });
}
