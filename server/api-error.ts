import type { NextFunction, Request, Response } from 'express';
import { AuthError } from './auth.js';
import { FeatureError } from './feature-context.js';
import { FileAccessError } from './files.js';

const UNEXPECTED = '서버 처리 중 오류가 발생했습니다.';

/** What an API error answers: a message written for the user keeps its text and status; anything unexpected is a plain 500. */
export function apiError(error: Error & { status?: number; code?: string }): { status: number; message: string } {
  // A FeatureError is written for the user whatever its status: a 502 says the mail or Dooray server could not be reached.
  if (error instanceof FeatureError) return { status: error.status, message: error.message };
  if (error instanceof SyntaxError && error.status === 400) return { status: 400, message: '올바른 JSON 요청을 보내세요.' };
  if (error instanceof AuthError) return { status: error.status, message: error.message };
  if (error instanceof FileAccessError) return { status: 400, message: error.message };
  if (error.code === 'ENOENT') return { status: 404, message: error.message };
  if (error.code === 'EEXIST') return { status: 409, message: '같은 이름의 파일이 이미 있습니다. 다른 이름으로 업로드하세요.' };
  if (error.status === 413) return { status: 413, message: '파일 크기는 20MB 이하여야 합니다.' };
  if (error.status && error.status >= 400 && error.status < 500) return { status: error.status, message: error.message };
  return { status: 500, message: UNEXPECTED };
}

export function apiErrorHandler(error: Error & { status?: number; code?: string }, _req: Request, res: Response, _next: NextFunction): void {
  if (res.headersSent) { res.destroy(error); return; }
  const { status, message } = apiError(error);
  if (status === 500) console.error('요청 처리 중 예기치 않은 오류', error);
  res.status(status).json({ error: message });
}
