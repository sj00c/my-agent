import assert from 'node:assert/strict';
import test from 'node:test';
import { apiError } from './api-error.js';
import { FeatureError } from './feature-context.js';
import { FileAccessError } from './files.js';

test('a message written for the user reaches the user whatever its status; only unexpected errors become a plain 500', () => {
  assert.deepEqual(apiError(new FeatureError(502, '메일 서버에 연결할 수 없습니다.')), { status: 502, message: '메일 서버에 연결할 수 없습니다.' });
  assert.deepEqual(apiError(new FeatureError(503, 'IMAP 서비스 종료 중')), { status: 503, message: 'IMAP 서비스 종료 중' });
  assert.deepEqual(apiError(new FeatureError(409, '이미 연결된 메일함입니다.')), { status: 409, message: '이미 연결된 메일함입니다.' });
  assert.deepEqual(apiError(new FileAccessError('작업 폴더 밖의 경로입니다.')), { status: 400, message: '작업 폴더 밖의 경로입니다.' });
  assert.deepEqual(apiError(Object.assign(new Error('exists'), { code: 'EEXIST' })), { status: 409, message: '같은 이름의 파일이 이미 있습니다. 다른 이름으로 업로드하세요.' });
  assert.deepEqual(apiError(Object.assign(new Error('too big'), { status: 413 })), { status: 413, message: '파일 크기는 20MB 이하여야 합니다.' });
  assert.deepEqual(apiError(Object.assign(new SyntaxError('Unexpected token'), { status: 400 })), { status: 400, message: '올바른 JSON 요청을 보내세요.' });
  // Internal text (a database error, a bug) never reaches the user.
  assert.deepEqual(apiError(Object.assign(new Error('SQLITE_BUSY: database is locked'), { code: 'ERR_SQLITE_ERROR' })), { status: 500, message: '서버 처리 중 오류가 발생했습니다.' });
  assert.deepEqual(apiError(Object.assign(new Error('upstream'), { status: 502 })), { status: 500, message: '서버 처리 중 오류가 발생했습니다.' });
});
