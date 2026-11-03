import express from 'express';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { access, mkdir, mkdtemp, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { VoiceCall, VoiceChoice, VoiceClip, VoiceRecord, VoiceSegment, VoiceSetup } from '../shared/voice.js';
import { voiceLanguages } from '../shared/voice.js';
import { FeatureError, requireSession, route, type FeatureContext, type FeatureService } from './feature-context.js';

const MODEL_BYTES = 147951465;
const MODEL_SHA = '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe';
const MODEL_URL = 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin';
const MAX_AUDIO = 16000 * 2 * 35 + 44;
const message = (error: unknown) => error instanceof Error ? error.message : '음성 작업에 실패했습니다.';

async function executable(candidates: (string | undefined)[]): Promise<string | null> {
  for (const candidate of candidates) {
    if (!candidate || !path.isAbsolute(candidate)) continue;
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* Try supported installation locations. */ }
  }
  return null;
}

function run(file: string, args: string[], signal: AbortSignal, timeout: number, input?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) { reject(new FeatureError(499, '음성 작업이 취소되었습니다.')); return; }
    const child = spawn(file, args, { detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, HOMEBREW_NO_AUTO_UPDATE: '1', HOMEBREW_NO_ENV_HINTS: '1' } });
    let stdout = '', stderr = '', failure: Error | undefined;
    let killTimer: NodeJS.Timeout | undefined;
    const kill = (signal: NodeJS.Signals) => {
      try { if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signal); else child.kill(signal); }
      catch { /* The process group may already have exited. */ }
    };
    const stop = (error: Error) => { failure ??= error; kill('SIGTERM'); killTimer ??= setTimeout(() => kill('SIGKILL'), 1500); };
    const abort = () => stop(new FeatureError(499, '음성 작업이 취소되었습니다.'));
    const timer = setTimeout(() => stop(new FeatureError(504, '음성 처리 시간이 초과되었습니다.')), timeout);
    signal.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk: Buffer) => { if (failure) return; stdout += chunk.toString(); if (stdout.length > 128000) stop(new Error('음성 처리 출력이 너무 큽니다.')); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString()).slice(-4000); });
    child.stdin.on('error', () => { /* Early process exits are reported by close. */ });
    child.stdin.end(input);
    child.on('error', error => { failure = error; });
    child.on('close', code => {
      clearTimeout(timer); clearTimeout(killTimer); signal.removeEventListener('abort', abort);
      if (failure) reject(failure);
      else if (code !== 0) reject(new FeatureError(500, `음성 엔진 종료 (${code}): ${stderr.slice(-600)}`));
      else resolve(stdout);
    });
  });
}

/** Accept only canonical, bounded 16 kHz mono PCM WAV; no decoder or attacker-selected paths. */
function validateWav(body: unknown): asserts body is Buffer {
  if (!Buffer.isBuffer(body) || body.length < 46 || body.length > MAX_AUDIO || body.toString('ascii', 0, 4) !== 'RIFF'
    || body.toString('ascii', 8, 12) !== 'WAVE' || body.toString('ascii', 12, 16) !== 'fmt '
    || body.readUInt32LE(16) !== 16 || body.readUInt16LE(20) !== 1 || body.readUInt16LE(22) !== 1
    || body.readUInt32LE(24) !== 16000 || body.readUInt32LE(28) !== 32000 || body.readUInt16LE(32) !== 2
    || body.readUInt16LE(34) !== 16 || body.toString('ascii', 36, 40) !== 'data'
    || body.readUInt32LE(40) !== body.length - 44 || body.readUInt32LE(4) !== body.length - 8 || body.length % 2 !== 0) {
    throw new FeatureError(400, '최대 35초의 16 kHz mono PCM16 WAV만 지원합니다.');
  }
}

function wavDuration(buffer: Buffer): number {
  if (buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') throw new FeatureError(500, '음성 엔진이 WAV를 생성하지 못했습니다.');
  let byteRate = 0, dataBytes = 0;
  for (let offset = 12; offset + 8 <= buffer.length;) {
    const size = buffer.readUInt32LE(offset + 4), kind = buffer.toString('ascii', offset, offset + 4);
    if (offset + 8 + size > buffer.length) throw new FeatureError(500, '잘못된 WAV 길이입니다.');
    if (kind === 'fmt ' && size >= 16) byteRate = buffer.readUInt32LE(offset + 16);
    if (kind === 'data') dataBytes += size;
    offset += 8 + size + (size % 2);
  }
  if (!byteRate || !dataBytes) throw new FeatureError(500, 'WAV 재생 시간을 측정하지 못했습니다.');
  return Math.round(dataBytes / byteRate * 1000);
}

export function installVoice(context: FeatureContext): FeatureService {
  const { app, store } = context;
  const directory = path.join(store.root, 'voice');
  const model = path.join(directory, 'ggml-base.bin');
  store.db.exec(`CREATE TABLE IF NOT EXISTS voice_calls (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    started_at TEXT NOT NULL, ended_at TEXT, muted INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS voice_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    call_id TEXT REFERENCES voice_calls(id) ON DELETE CASCADE, role TEXT NOT NULL,
    text TEXT NOT NULL, turn_id TEXT, at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS voice_records_session ON voice_records(session_id, id);`);
  if (!(store.db.prepare('PRAGMA table_info(voice_calls)').all() as { name: string }[]).some(row => row.name === 'recording')) store.db.exec('ALTER TABLE voice_calls ADD COLUMN recording INTEGER NOT NULL DEFAULT 0');
  store.db.exec(`CREATE TABLE IF NOT EXISTS voice_clips (
    id TEXT PRIMARY KEY, session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
    call_id TEXT REFERENCES voice_calls(id) ON DELETE CASCADE, role TEXT NOT NULL, text TEXT NOT NULL,
    duration_ms INTEGER NOT NULL, segments TEXT NOT NULL, bytes INTEGER NOT NULL, retained INTEGER NOT NULL, at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS voice_clips_session ON voice_clips(session_id, at);`);
  store.db.prepare('UPDATE voice_calls SET ended_at = ? WHERE ended_at IS NULL').run(new Date().toISOString());
  let active: { id: string; sessionId: string; touched: number; turnId?: string; submitting: boolean; messages: Map<string, string> } | null = null;
  let setup: VoiceSetup['setup'] = { state: 'idle', bytes: 0, total: MODEL_BYTES };
  let setupAbort: AbortController | null = null;
  let setupTask: Promise<void> | null = null;
  let transcription: AbortController | null = null;
  let speech: AbortController | null = null;
  const processes = new Set<AbortController>();
  let voices: VoiceChoice[] | null = null;
  const replies = new Map<string, { sessionId: string; voice: boolean; complete: boolean; messages: Map<string, string>; tooLong: boolean }>();
  const clipDirectory = path.join(directory, 'clips');
  let reservedBytes = 0, reservedClips = 0, shuttingDown = false;
  const clipPath = (id: string) => {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new FeatureError(400, '잘못된 음성 클립 ID입니다.');
    return path.join(clipDirectory, `${id}.wav`);
  };
  function clip(id: string): VoiceClip {
    const row = store.db.prepare('SELECT id, session_id AS sessionId, call_id AS callId, role, text, duration_ms AS durationMs, segments, retained, at FROM voice_clips WHERE id = ?').get(id) as unknown as Omit<VoiceClip, 'segments'> & { segments: string } | undefined;
    if (!row) throw new FeatureError(404, '음성 클립을 찾을 수 없습니다.');
    requireSession(context, row.sessionId);
    return { ...row, retained: Boolean(row.retained), segments: JSON.parse(row.segments) as VoiceSegment[] };
  }
  async function removeClip(id: string) {
    await rm(clipPath(id), { force: true });
    store.db.prepare('DELETE FROM voice_clips WHERE id = ?').run(id);
  }
  async function saveClip(file: string, value: Omit<VoiceClip, 'id' | 'at'>): Promise<VoiceClip> {
    const bytes = (await stat(file)).size;
    if (shuttingDown) throw new FeatureError(503, '음성 서비스가 종료 중입니다.');
    const usage = store.db.prepare('SELECT COALESCE(SUM(bytes),0) AS bytes, COUNT(*) AS count FROM voice_clips').get() as { bytes: number; count: number };
    if (bytes > 12 * 1048576 || usage.bytes + reservedBytes + bytes > 256 * 1048576 || usage.count + reservedClips >= 500) throw new FeatureError(507, '음성 저장 한도(256 MiB / 500클립)에 도달했습니다. 음성 기록에서 클립을 삭제하세요.');
    reservedBytes += bytes; reservedClips++;
    const id = randomUUID(), at = new Date().toISOString();
    try {
      await mkdir(clipDirectory, { recursive: true, mode: 0o700 });
      await rename(file, clipPath(id));
      if (shuttingDown) throw new FeatureError(503, '음성 서비스가 종료 중입니다.');
      store.db.prepare('INSERT INTO voice_clips(id,session_id,call_id,role,text,duration_ms,segments,bytes,retained,at) VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, value.sessionId, value.callId, value.role, value.text, value.durationMs, JSON.stringify(value.segments), bytes, Number(value.retained), at);
      return { ...value, id, at };
    } catch (error) { await rm(clipPath(id), { force: true }); throw error; }
    finally { reservedBytes -= bytes; reservedClips--; }
  }
  const engine = () => executable([process.env.MYBOT_WHISPER_BIN, '/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli', ...((process.env.PATH || '').split(path.delimiter).map(p => path.join(p, process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli')))]);
  const brew = () => executable(['/opt/homebrew/bin/brew', '/usr/local/bin/brew']);
  const modelReady = async () => { try { return (await stat(model)).size === MODEL_BYTES; } catch { return false; } };
  async function nativeVoices(): Promise<VoiceChoice[]> {
    if (process.platform !== 'darwin') return [];
    if (voices) return voices;
    const controller = new AbortController(); processes.add(controller);
    try {
      const output = await run('/usr/bin/say', ['-v', '?'], controller.signal, 10000);
      voices = output.split('\n').flatMap(line => {
        const match = /^(.+?)\s+([a-z]{2,3}_[A-Za-z_]+)\s+#/.exec(line);
        return match ? [{ id: match[1].trim(), name: match[1].trim(), language: match[2].replaceAll('_', '-') }] : [];
      });
      return voices;
    } finally { processes.delete(controller); }
  }
  function records(sessionId: string, callId?: string): VoiceRecord[] {
    return store.db.prepare(`SELECT id, call_id AS callId, role, text, turn_id AS turnId, at FROM voice_records WHERE session_id = ? ${callId ? 'AND call_id = ?' : ''} ORDER BY id DESC LIMIT 300`).all(...(callId ? [sessionId, callId] : [sessionId])) as unknown as VoiceRecord[];
  }
  function record(sessionId: string, callId: string | null, role: VoiceRecord['role'], text: string, turnId: string | null = null) {
    store.db.prepare('INSERT INTO voice_records(session_id,call_id,role,text,turn_id,at) VALUES (?,?,?,?,?,?)').run(sessionId, callId, role, text, turnId, new Date().toISOString());
  }
  function endCall() {
    speech?.abort(); transcription?.abort();
    if (active) {
      const partial = [...active.messages.values()].join('\n\n').trim();
      if (partial) record(active.sessionId, active.id, 'assistant', partial, active.turnId || null);
      store.db.prepare('UPDATE voice_calls SET ended_at = ? WHERE id = ?').run(new Date().toISOString(), active.id);
      context.changed('voice', active.sessionId);
    }
    active = null;
  }
  function call(id: string): VoiceCall {
    const row = store.db.prepare('SELECT id, session_id AS sessionId, started_at AS startedAt, ended_at AS endedAt, muted, recording FROM voice_calls WHERE id = ?').get(id) as unknown as VoiceCall | undefined;
    if (!row) throw new FeatureError(404, '통화를 찾을 수 없습니다.');
    requireSession(context, row.sessionId);
    return { ...row, muted: Boolean(row.muted), recording: Boolean(row.recording), records: records(row.sessionId, id).reverse() };
  }
  function current(id: string) {
    if (!active || active.id !== id) throw new FeatureError(409, '종료되었거나 다른 창에서 진행 중인 통화입니다.');
    requireSession(context, active.sessionId); active.touched = Date.now(); return active;
  }
  function disconnected(req: Request, res: Response, controller: AbortController) {
    const abort = () => { if (!res.writableEnded) controller.abort(); };
    req.once('aborted', abort); res.once('close', abort);
    return () => { req.off('aborted', abort); res.off('close', abort); };
  }
  const unsubscribe = context.onEvent((sessionId, event) => {
    let reply = replies.get(event.turnId);
    if (!reply && (event.type === 'user' || event.type === 'text')) {
      reply = { sessionId, voice: context.submission(event.turnId)?.source === 'voice', complete: false, messages: new Map(), tooLong: false };
      replies.set(event.turnId, reply);
      if (replies.size > 64) replies.delete(replies.keys().next().value!);
    }
    if (reply && context.submission(event.turnId)?.source === 'voice') { reply.voice = true; reply.messages.clear(); }
    if (reply && event.type === 'text' && !reply.voice && !reply.tooLong) {
      reply.messages.set(event.messageId, event.mode === 'replace' ? event.text : (reply.messages.get(event.messageId) || '') + event.text);
      if ([...reply.messages.values()].reduce((total, text) => total + text.length, 0) > 24000) { reply.tooLong = true; reply.messages.clear(); }
    }
    if (reply && event.type === 'status') reply.complete = event.status === 'completed';
    const item = active;
    if (!item || item.sessionId !== sessionId) return;
    if (event.type === 'user' && item.submitting && context.submission(event.turnId)?.source === 'voice') item.turnId = event.turnId;
    if (event.turnId !== item.turnId) return;
    if (event.type === 'text') item.messages.set(event.messageId, event.mode === 'replace' ? event.text : (item.messages.get(event.messageId) || '') + event.text);
    if (event.type === 'status' && ['completed', 'cancelled', 'failed'].includes(event.status)) {
      const text = [...item.messages.values()].join('\n\n').trim();
      if (text) record(sessionId, item.id, 'assistant', text, event.turnId);
      item.messages.clear(); item.turnId = undefined;
    }
  });
  const cleanupSession = async (sessionId: string) => {
    if (active?.sessionId === sessionId) endCall();
    for (const [id, reply] of replies) if (reply.sessionId === sessionId) replies.delete(id);
    for (const row of store.db.prepare('SELECT id FROM voice_clips WHERE session_id = ?').all(sessionId) as { id: string }[]) await removeClip(row.id);
    store.db.prepare('DELETE FROM voice_records WHERE session_id = ?').run(sessionId);
    store.db.prepare('DELETE FROM voice_calls WHERE session_id = ?').run(sessionId);
  };
  context.beforeDeleteSession.add(cleanupSession);
  let pruning: Promise<void> | null = null;
  const lease = setInterval(() => {
    if (active && Date.now() - active.touched > 45000) endCall();
    if (!pruning) {
      const expired = store.db.prepare('SELECT id FROM voice_clips WHERE retained = 0 AND at < ?').all(new Date(Date.now() - 10 * 60000).toISOString()) as { id: string }[];
      pruning = (async () => { for (const row of expired) await removeClip(row.id); })().catch(() => undefined).finally(() => { pruning = null; });
    }
  }, 15000);
  lease.unref();

  app.get('/api/voice/replies/:turnId', route((req, res) => {
    const sessionId = String(req.query.sessionId || ''); requireSession(context, sessionId);
    const reply = replies.get(String(req.params.turnId));
    if (!reply || reply.sessionId !== sessionId) throw new FeatureError(404, '최근 완료된 답변을 찾을 수 없습니다.');
    res.json({ text: reply.complete && !reply.voice ? [...reply.messages.values()].join('\n\n').trim() : '', voice: reply.voice, tooLong: reply.tooLong });
  }));
  app.get('/api/voice/status', route(async (_req, res) => {
    res.json({ engineReady: Boolean(await engine()), modelReady: await modelReady(), canInstall: Boolean(await brew()), nativeTts: process.platform === 'darwin', voices: await nativeVoices(), setup, activeCall: active ? { id: active.id, sessionId: active.sessionId } : null } satisfies VoiceSetup);
  }));
  app.post('/api/voice/setup/:kind', route(async (req, res) => {
    if (setupAbort) throw new FeatureError(409, '설정 작업이 이미 실행 중입니다.');
    const kind = String(req.params.kind);
    if (!['engine', 'model'].includes(kind)) throw new FeatureError(400, '지원하지 않는 설정 작업입니다.');
    const installer = kind === 'engine' ? await brew() : null;
    if (kind === 'engine' && !installer) throw new FeatureError(409, process.platform === 'win32'
      ? 'Windows에서는 음성 인식 엔진 자동 설치를 지원하지 않습니다. whisper.cpp Windows 빌드를 직접 설치한 후 PATH에 whisper-cli.exe를 두거나 MYBOT_WHISPER_BIN에 절대 경로를 설정하세요.'
      : 'Homebrew가 없습니다. whisper.cpp를 직접 설치한 후 MYBOT_WHISPER_BIN에 whisper-cli 절대 경로를 설정하세요.');
    if (setupAbort) throw new FeatureError(409, '설정 작업이 이미 실행 중입니다.');
    const controller = new AbortController(); setupAbort = controller;
    setup = { state: kind === 'engine' ? 'installing' : 'downloading', bytes: 0, total: MODEL_BYTES };
    setupTask = (async () => {
      const partial = `${model}.download`;
      try {
        await mkdir(directory, { recursive: true, mode: 0o700 });
        if (kind === 'engine') await run(installer!, ['install', 'whisper-cpp'], controller.signal, 20 * 60000);
        else {
          const response = await fetch(MODEL_URL, { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(20 * 60000)]) });
          if (!response.ok || !response.body) throw new Error(`모델 다운로드 실패 (${response.status})`);
          const file = await open(partial, 'w', 0o600);
          const hash = createHash('sha256');
          try {
            const reader = response.body.getReader();
            for (let next = await reader.read(); !next.done; next = await reader.read()) {
              const chunk = next.value;
              setup.bytes += chunk.length;
              if (setup.bytes > MODEL_BYTES) { await reader.cancel(); throw new Error('모델 크기가 공식 배포본과 다릅니다.'); }
              hash.update(chunk); await file.writeFile(chunk);
            }
          } finally { await file.close(); }
          if (setup.bytes !== MODEL_BYTES || hash.digest('hex') !== MODEL_SHA) throw new Error('모델 SHA-256 검증에 실패했습니다.');
          await rename(partial, model);
        }
        setup.state = 'ready';
      } catch (error) { setup.state = controller.signal.aborted ? 'cancelled' : 'failed'; setup.error = message(error); }
      finally { await rm(partial, { force: true }).catch(() => undefined); setupAbort = null; context.changed('voice'); }
    })();
    res.status(202).json({ setup });
  }));
  app.delete('/api/voice/setup', route((_req, res) => { setupAbort?.abort(); res.json({ cancelled: Boolean(setupAbort) }); }));
  app.post('/api/voice/transcriptions', express.raw({ type: 'audio/wav', limit: MAX_AUDIO }), route(async (req, res) => {
    const sessionId = String(req.query.sessionId || ''); requireSession(context, sessionId);
    const language = String(req.query.language || 'auto');
    if (!voiceLanguages.some(([id]) => id === language)) throw new FeatureError(400, '지원하지 않는 인식 언어입니다.');
    if (active && (req.query.callId !== active.id || active.sessionId !== sessionId)) throw new FeatureError(409, '현재 통화가 마이크를 사용 중입니다.');
    if (req.query.callId) { const item = current(String(req.query.callId)); if (call(item.id).muted) throw new FeatureError(409, '마이크가 음소거되었습니다.'); }
    validateWav(req.body);
    if (transcription) throw new FeatureError(409, '이전 음성을 처리 중입니다.');
    const controller = new AbortController(); transcription = controller; processes.add(controller);
    const detach = disconnected(req, res, controller);
    let temporary: string | undefined;
    try {
      const binary = await engine();
      if (!binary || !await modelReady()) throw new FeatureError(409, '먼저 로컬 음성 엔진과 다국어 모델을 설치하세요.');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      temporary = await mkdtemp(path.join(directory, 'audio-'));
      const wav = path.join(temporary, 'input.wav'), out = path.join(temporary, 'result');
      await writeFile(wav, req.body, { mode: 0o600 });
      await run(binary, ['-m', model, '-f', wav, '-l', language, '-otxt', '-oj', '-of', out, '-np'], controller.signal, 120000);
      const text = (await readFile(`${out}.txt`, 'utf8')).trim();
      const result = JSON.parse(await readFile(`${out}.json`, 'utf8')) as { transcription?: { offsets?: { from?: number; to?: number }; text?: string }[] };
      const durationMs = wavDuration(req.body);
      const segments: VoiceSegment[] = (result.transcription || []).flatMap(item => {
        const startMs = item.offsets?.from, endMs = item.offsets?.to;
        return typeof startMs === 'number' && typeof endMs === 'number' && startMs >= 0 && endMs > startMs && startMs < durationMs && typeof item.text === 'string'
          ? [{ text: item.text.trim(), startMs, endMs: Math.min(endMs, durationMs) }] : [];
      });
      const callId = req.query.callId ? String(req.query.callId) : null;
      const retain = callId ? call(callId).recording : req.query.recording === 'true';
      const saved = retain && text ? await saveClip(wav, { sessionId, callId, role: callId ? 'user' : 'dictation', text, durationMs, segments, retained: true }) : undefined;
      if (!callId && text) record(sessionId, null, 'dictation', text);
      res.json({ text, segments, clip: saved });
    } finally { detach(); if (transcription === controller) transcription = null; processes.delete(controller); if (temporary) await rm(temporary, { recursive: true, force: true }); }
  }));
  app.get('/api/voice/history', route((req, res) => {
    const sessionId = String(req.query.sessionId || ''); requireSession(context, sessionId);
    const calls = store.db.prepare('SELECT id, started_at AS startedAt, ended_at AS endedAt FROM voice_calls WHERE session_id = ? ORDER BY started_at DESC LIMIT 100').all(sessionId);
    const clips = (store.db.prepare('SELECT id FROM voice_clips WHERE session_id = ? AND retained = 1 ORDER BY at DESC LIMIT 500').all(sessionId) as { id: string }[]).map(row => clip(row.id));
    res.json({ calls, records: records(sessionId).reverse(), clips, storageLimitBytes: 256 * 1048576 });
  }));
  app.get('/api/voice/clips/:id/audio', route((req, res, next) => {
    const item = clip(String(req.params.id));
    res.setHeader('Cache-Control', 'no-store');
    res.type('audio/wav').sendFile(clipPath(item.id), error => { if (error) next(error); });
  }));
  app.delete('/api/voice/clips/:id', route(async (req, res) => {
    const item = clip(String(req.params.id)); await removeClip(item.id); res.json({ deleted: true });
  }));
  app.post('/api/voice/speech/clips', route(async (req, res) => {
    const sessionId = String(req.body?.sessionId || ''); requireSession(context, sessionId);
    const callId = typeof req.body?.callId === 'string' ? req.body.callId : null;
    if (active && (callId !== active.id || active.sessionId !== sessionId)) throw new FeatureError(409, '다른 통화가 음성을 사용 중입니다.');
    if (callId) current(callId);
    if (process.platform !== 'darwin') throw new FeatureError(409, '저장 가능한 음성 생성에는 macOS 시스템 음성이 필요합니다.');
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const voice = String(req.body?.voice || ''), rate = Number(req.body?.rate ?? 1);
    if (!text || text.length > 1200 || !Number.isFinite(rate) || rate < 0.5 || rate > 2) throw new FeatureError(400, '음성 구간은 1~1200자, 속도는 0.5~2여야 합니다.');
    if (voice && !(await nativeVoices()).some(item => item.id === voice)) throw new FeatureError(400, '설치되지 않은 음성입니다.');
    const retain = callId ? call(callId).recording : req.body?.recording === true;
    if (speech) throw new FeatureError(409, '이전 음성 구간을 생성 중입니다.');
    const controller = new AbortController(); speech = controller; processes.add(controller);
    const detach = disconnected(req, res, controller);
    let temporary: string | undefined;
    try {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      temporary = await mkdtemp(path.join(directory, 'speech-'));
      const file = path.join(temporary, 'speech.wav');
      await run('/usr/bin/say', [...(voice ? ['-v', voice] : []), '-r', String(Math.round(rate * 180)), '-o', file, '--file-format=WAVE', '--data-format=LEI16@22050'], controller.signal, 120000, text);
      if ((await stat(file)).size > 12 * 1048576) throw new FeatureError(413, '생성된 음성 구간이 너무 큽니다.');
      const durationMs = wavDuration(await readFile(file));
      if (controller.signal.aborted) throw new FeatureError(499, '음성 생성이 취소되었습니다.');
      const saved = await saveClip(file, { sessionId, callId, role: 'assistant', text, durationMs, segments: [{ text, startMs: 0, endMs: durationMs }], retained: retain });
      res.json({ clip: saved, audioUrl: `/api/voice/clips/${saved.id}/audio` });
    } finally {
      detach(); processes.delete(controller); if (speech === controller) speech = null;
      if (temporary) await rm(temporary, { recursive: true, force: true });
    }
  }));
  app.post('/api/voice/calls', route(async (req, res) => {
    const sessionId = String(req.body?.sessionId || ''); requireSession(context, sessionId);
    if (active || transcription) throw new FeatureError(409, '다른 창의 통화 또는 받아쓰기를 먼저 종료하세요.');
    if (!await engine() || !await modelReady()) throw new FeatureError(409, '먼저 음성 엔진과 모델을 설치하세요.');
    if (active || transcription) throw new FeatureError(409, '다른 음성 작업이 시작되었습니다.');
    const id = randomUUID();
    speech?.abort();
    if (req.body?.recording !== undefined && typeof req.body.recording !== 'boolean') throw new FeatureError(400, '녹음 저장 동의는 boolean이어야 합니다.');
    store.db.prepare('INSERT INTO voice_calls(id,session_id,started_at,recording) VALUES (?,?,?,?)').run(id, sessionId, new Date().toISOString(), req.body?.recording === true ? 1 : 0);
    active = { id, sessionId, touched: Date.now(), submitting: false, messages: new Map() };
    res.status(201).json(call(id));
  }));
  app.get('/api/voice/calls/:id', route((req, res) => res.json(call(String(req.params.id)))));
  app.patch('/api/voice/calls/:id', route((req, res) => {
    const item = current(String(req.params.id));
    if (req.body?.muted !== undefined) {
      if (typeof req.body.muted !== 'boolean') throw new FeatureError(400, 'muted는 boolean이어야 합니다.');
      store.db.prepare('UPDATE voice_calls SET muted = ? WHERE id = ?').run(req.body.muted ? 1 : 0, item.id);
      if (req.body.muted) transcription?.abort();
    }
    res.json({ alive: true });
  }));
  app.delete('/api/voice/calls/:id', route((req, res) => {
    const id = String(req.params.id); call(id); if (active?.id === id) endCall(); res.json({ ended: true });
  }));
  app.post('/api/voice/calls/:id/turns', route(async (req, res) => {
    const item = current(String(req.params.id));
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    if (!text || text.length > 12000) throw new FeatureError(400, '음성 텍스트는 1~12000자여야 합니다.');
    if (item.submitting) throw new FeatureError(409, '음성 메시지를 전송 중입니다.');
    if (item.turnId) throw new FeatureError(409, '현재 답변을 먼저 중지하거나 완료될 때까지 기다리세요.');
    if (call(item.id).muted) throw new FeatureError(409, '마이크가 음소거되었습니다.');
    speech?.abort(); item.submitting = true; item.messages.clear();
    try {
      const result = await context.submit(item.sessionId, text, { source: 'voice', mode: 'queue' });
      item.turnId = result.turnId; record(item.sessionId, item.id, 'user', text, result.turnId); res.status(202).json(result);
    } finally { item.submitting = false; }
  }));
  app.post('/api/voice/speech', route(async (req, res) => {
    const sessionId = String(req.body?.sessionId || ''); requireSession(context, sessionId);
    if (active && (req.body?.callId !== active.id || active.sessionId !== sessionId)) throw new FeatureError(409, '다른 통화가 스피커를 사용 중입니다.');
    if (req.body?.callId) current(String(req.body.callId));
    if (process.platform !== 'darwin') throw new FeatureError(409, '이 OS에서는 브라우저 음성을 선택하세요.');
    const text = typeof req.body?.text === 'string' ? req.body.text.trim() : '';
    const voice = String(req.body?.voice || ''); const rate = Number(req.body?.rate ?? 1);
    if (!text || text.length > 24000 || !Number.isFinite(rate) || rate < 0.5 || rate > 2) throw new FeatureError(400, '음성 텍스트 또는 속도가 유효하지 않습니다.');
    if (voice && !(await nativeVoices()).some(item => item.id === voice)) throw new FeatureError(400, '설치되지 않은 음성입니다.');
    speech?.abort(); const controller = new AbortController(); speech = controller; processes.add(controller);
    const detach = disconnected(req, res, controller);
    try {
      // Read text from stdin; text is never interpreted as command-line flags or shell syntax.
      await run('/usr/bin/say', [...(voice ? ['-v', voice] : []), '-r', String(Math.round(rate * 180))], controller.signal, 10 * 60000, text);
      res.json({ spoken: true });
    } finally { detach(); processes.delete(controller); if (speech === controller) speech = null; }
  }));
  app.delete('/api/voice/audio', route((req, res) => {
    if (active && req.query.callId !== active.id) throw new FeatureError(409, '다른 통화의 음성을 중지할 수 없습니다.');
    speech?.abort(); transcription?.abort(); res.json({ cancelled: true });
  }));
  return { async close() {
    shuttingDown = true; clearInterval(lease); unsubscribe(); context.beforeDeleteSession.delete(cleanupSession);
    endCall(); setupAbort?.abort(); for (const process of processes) process.abort();
    await setupTask; await pruning;
    for (const row of store.db.prepare('SELECT id FROM voice_clips WHERE retained = 0').all() as { id: string }[]) await removeClip(row.id);
  } };
}
