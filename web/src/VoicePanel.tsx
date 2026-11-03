import { useEffect, useRef, useState } from 'react';
import type { SessionDetail, SessionEvent } from '../../shared/types';
import type { Preferences } from '../../shared/preferences';
import { voiceLanguages, type VoiceCall, type VoiceClip, type VoiceRecord, type VoiceSetup } from '../../shared/voice';
import { Icon } from './Icon';
import { api, ApiError, errorMessage } from './use-session';
import './voice-panel.css';

interface Props { sessionId: string; onDictation?: (text: string) => void }
interface Capture { close(): void; finish(): void }
type Phase = 'idle' | 'permission' | 'listening' | 'transcribing' | 'waiting' | 'speaking' | 'muted';
const labels: Record<Phase, string> = { idle: '준비', permission: '마이크 권한 확인 중', listening: '듣는 중', transcribing: '기기에서 음성 인식 중', waiting: '답변 기다리는 중', speaking: '답변 읽는 중', muted: '마이크 음소거' };
const json = (value: unknown): RequestInit => ({ method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) });
function sensitiveField(target: EventTarget | null) {
  if (!(target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement)) return false;
  return target instanceof HTMLInputElement && target.type === 'password'
    || /password|secret|token|api.?key|one-time-code/i.test(`${target.autocomplete} ${target.name} ${target.id} ${target.getAttribute('data-sensitive') || ''}`);
}
function wav(samples: Float32Array[], sampleRate: number): Blob {
  const length = samples.reduce((total, part) => total + part.length, 0);
  const input = new Float32Array(length); let offset = 0;
  for (const part of samples) { input.set(part, offset); offset += part.length; }
  const count = Math.floor(length * 16000 / sampleRate);
  const buffer = new ArrayBuffer(44 + count * 2); const view = new DataView(buffer);
  const text = (at: number, value: string) => { for (let i = 0; i < value.length; i++) view.setUint8(at + i, value.charCodeAt(i)); };
  text(0, 'RIFF'); view.setUint32(4, 36 + count * 2, true); text(8, 'WAVE'); text(12, 'fmt ');
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, 16000, true); view.setUint32(28, 32000, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  text(36, 'data'); view.setUint32(40, count * 2, true);
  for (let i = 0; i < count; i++) {
    const source = i * sampleRate / 16000, index = Math.floor(source), fraction = source - index;
    const sample = Math.max(-1, Math.min(1, input[index] * (1 - fraction) + (input[Math.min(index + 1, length - 1)] || 0) * fraction));
    view.setInt16(44 + i * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return new Blob([buffer], { type: 'audio/wav' });
}
const worklet = `class Capture extends AudioWorkletProcessor {
  constructor() { super(); this.buffer = new Float32Array(2048); this.offset = 0; }
  process(inputs) {
    const input = inputs[0]?.[0];
    if (input) for (let i = 0; i < input.length; i++) {
      this.buffer[this.offset++] = input[i];
      if (this.offset === this.buffer.length) { this.port.postMessage(this.buffer, [this.buffer.buffer]); this.buffer = new Float32Array(2048); this.offset = 0; }
    }
    return true;
  }
} registerProcessor('mybot-voice-capture', Capture);`;

export default function VoicePanel({ sessionId, onDictation }: Props) {
  const [status, setStatus] = useState<VoiceSetup | null>(null);
  const [phase, setPhase] = useState<Phase>('idle');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [call, setCall] = useState<VoiceCall | null>(null);
  const [language, setLanguage] = useState('auto');
  const [voice, setVoice] = useState('native:');
  const [rate, setRate] = useState(1);
  const [enabled, setEnabled] = useState(true);
  const [recording, setRecording] = useState(false);
  const [microphoneOn, setMicrophoneOn] = useState(false);
  const [browserVoices, setBrowserVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [transcript, setTranscript] = useState('');
  const [records, setRecords] = useState<VoiceRecord[]>([]);
  const [clips, setClips] = useState<VoiceClip[]>([]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [level, setLevel] = useState(0);
  const [setupPending, setSetupPending] = useState(false);
  const [connection, setConnection] = useState('');
  const live = useRef(true), epoch = useRef(0), microphoneVersion = useRef(0);
  const currentSession = useRef(sessionId); currentSession.current = sessionId;
  const capture = useRef<Capture | null>(null);
  const media = useRef<MediaStream | null>(null);
  const callRef = useRef<VoiceCall | null>(null);
  const ownedTurn = useRef<string | null>(null);
  const submitting = useRef(false), eventsReady = useRef(false);
  const settings = useRef({ language, voice, rate, enabled, recording });
  settings.current = { language, voice, rate, enabled, recording };
  const dictationCallback = useRef(onDictation); dictationCallback.current = onDictation;
  const sttRequest = useRef<AbortController | null>(null), ttsRequest = useRef<AbortController | null>(null);
  const playback = useRef<HTMLAudioElement | null>(null), releasePlayback = useRef<(() => void) | null>(null);
  const playing = useRef(false), outputSince = useRef(0);
  const spoken = useRef({ text: '', at: 0 });
  const speechQueue = useRef<string[]>([]), speakerTask = useRef<number | null>(null);
  const stopping = useRef<Promise<void>>(Promise.resolve());
  const messages = useRef(new Map<string, Map<string, { text: string; emitted: string; revised: boolean }>>());
  const completed = useRef(new Map<string, SessionEvent>());
  const seen = useRef(new Set<number>());
  const showPhase = (value: Phase) => { if (live.current) setPhase(value); };
  const report = (cause: unknown) => { if (live.current) setError(errorMessage(cause)); };
  async function refreshStatus() {
    const result = await api<VoiceSetup>('/api/voice/status');
    if (live.current) setStatus(result);
    return result;
  }
  async function history() {
    const result = await api<{ records: VoiceRecord[]; clips: VoiceClip[] }>(`/api/voice/history?sessionId=${encodeURIComponent(sessionId)}`);
    if (live.current && currentSession.current === sessionId) { setRecords(result.records); setClips(result.clips); }
  }
  function closeMicrophone() {
    microphoneVersion.current++;
    capture.current?.close(); capture.current = null;
    media.current?.getTracks().forEach(track => track.stop()); media.current = null;
    if (live.current) { setMicrophoneOn(false); setLevel(0); }
  }
  function cancelOutput() {
    ttsRequest.current?.abort(); ttsRequest.current = null;
    playback.current?.pause(); playback.current = null;
    releasePlayback.current?.(); releasePlayback.current = null;
    window.speechSynthesis?.cancel(); playing.current = false;
    speechQueue.current = []; speakerTask.current = null;
  }
  async function stopTurn(turnId: string | null) {
    if (turnId) await api(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, { ...json({ turnId, cancelQueued: false }), keepalive: true });
  }
  function interruptOwned() {
    const turnId = ownedTurn.current;
    ownedTurn.current = null; epoch.current++; submitting.current = false;
    sttRequest.current?.abort(); sttRequest.current = null; cancelOutput();
    stopping.current = stopping.current.catch(() => undefined).then(() => stopTurn(turnId));
    void stopping.current.catch(report);
    if (callRef.current && !callRef.current.muted) showPhase('listening');
  }
  async function endCall() {
    const item = callRef.current;
    interruptOwned(); closeMicrophone(); callRef.current = null;
    if (live.current) { setCall(null); showPhase('idle'); }
    if (item) await api(`/api/voice/calls/${item.id}`, { method: 'DELETE', keepalive: true }).catch(report);
    await stopping.current.catch(report);
    if (live.current) { void history().catch(report); void refreshStatus().catch(report); }
  }
  async function mute(value: boolean) {
    const item = callRef.current;
    closeMicrophone(); sttRequest.current?.abort();
    if (!item) { epoch.current++; showPhase('idle'); return; }
    item.muted = value; setCall({ ...item }); showPhase(value ? 'muted' : 'listening');
    try {
      await api(`/api/voice/calls/${item.id}`, { ...json({ muted: value }), method: 'PATCH' });
      if (!value && callRef.current?.id === item.id) await startCapture('call');
    } catch (cause) { report(cause); }
  }
  async function startCapture(mode: 'call' | 'dictation') {
    closeMicrophone();
    const version = microphoneVersion.current;
    let audio: AudioContext | undefined;
    try {
      if (!settings.current.enabled) throw new Error('환경설정에서 음성 기능을 활성화하세요.');
      if (sensitiveField(document.activeElement)) throw new Error('비밀 정보 입력 중에는 마이크를 사용할 수 없습니다.');
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('마이크는 localhost 또는 데스크톱 앱에서만 사용할 수 있습니다.');
      showPhase('permission');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: false }, video: false });
      if (!live.current || version !== microphoneVersion.current) { stream.getTracks().forEach(track => track.stop()); return; }
      media.current = stream;
      if (stream.getAudioTracks()[0]?.getSettings().echoCancellation === false) setNotice('이 입력 장치는 에코 제거를 지원하지 않습니다. 자동 끼어들기의 오감지를 줄이려면 헤드폰을 사용하세요.');
      audio = new AudioContext({ sampleRate: 16000 });
      const url = URL.createObjectURL(new Blob([worklet], { type: 'application/javascript' }));
      try { await audio.audioWorklet.addModule(url); } finally { URL.revokeObjectURL(url); }
      if (!live.current || version !== microphoneVersion.current) { await audio.close(); stream.getTracks().forEach(track => track.stop()); return; }
      const source = audio.createMediaStreamSource(stream), node = new AudioWorkletNode(audio, 'mybot-voice-capture'), silence = audio.createGain();
      silence.gain.value = 0; source.connect(node); node.connect(silence); silence.connect(audio.destination);
      const sampleRate = audio.sampleRate;
      let closed = false, chunks: Float32Array[] = [], preRoll: Float32Array[] = [];
      let elapsed = 0, voiced = 0, quiet = 0, candidate = 0, talking = mode === 'dictation', noise = 0.003, echoCandidate = false;
      const close = () => {
        if (closed) return; closed = true;
        node.port.onmessage = null; node.disconnect(); source.disconnect(); silence.disconnect();
        void audio!.close(); stream.getTracks().forEach(track => track.stop());
      };
      const finish = () => {
        if (closed) return;
        const parts = chunks, valid = voiced >= 0.2, suspectedEcho = echoCandidate;
        chunks = []; preRoll = []; elapsed = 0; voiced = 0; quiet = 0; candidate = 0; talking = mode === 'dictation'; echoCandidate = false;
        if (mode === 'dictation') closeMicrophone();
        if (!valid) { if (mode === 'dictation') { setError('음성이 감지되지 않았습니다. 입력 음량을 확인하세요.'); showPhase('idle'); } return; }
        void transcribe(wav(parts, sampleRate), mode, epoch.current, suspectedEcho);
      };
      node.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (closed || !live.current) return;
        if (sensitiveField(document.activeElement)) { void mute(true); setError('비밀 정보 입력란에 포커스가 있어 녹음을 중지했습니다.'); return; }
        const part = event.data, seconds = part.length / sampleRate;
        let energy = 0; for (const value of part) energy += value * value;
        const rms = Math.sqrt(energy / part.length); setLevel(Math.min(1, rms * 12));
        const output = playing.current, guard = output && performance.now() - outputSince.current < 250;
        // Browser AEC is combined with a noise floor, a higher playback threshold,
        // sustained-speech hysteresis and a startup guard; headphones remain recommended.
        const threshold = output ? Math.max(0.045, noise * 5) : Math.max(0.014, noise * 3);
        const speechDetected = !guard && rms > threshold;
        if (!talking) {
          preRoll.push(part); if (preRoll.length > 4) preRoll.shift();
          candidate = speechDetected ? candidate + seconds : 0;
          if (!output && !speechDetected) noise = Math.min(0.025, noise * 0.96 + rms * 0.04);
          if (candidate < (output ? 0.38 : 0.25)) return;
          echoCandidate = output; talking = true; voiced = candidate;
          chunks = preRoll.slice(); elapsed = chunks.reduce((sum, item) => sum + item.length / sampleRate, 0); preRoll = [];
          interruptOwned(); setNotice('음성을 감지했습니다. 이전 음성과 이 통화의 응답만 중지합니다.');
          return;
        }
        chunks.push(part); elapsed += seconds;
        if (speechDetected) { voiced += seconds; quiet = 0; } else quiet += seconds;
        if (elapsed >= 30 || mode === 'call' && quiet >= 0.9) finish();
      };
      capture.current = { close, finish };
      await audio.resume(); setMicrophoneOn(true); showPhase('listening');
    } catch (cause) {
      if (audio && audio.state !== 'closed') void audio.close();
      if (!live.current || version !== microphoneVersion.current) return;
      closeMicrophone();
      setError(`${errorMessage(cause)} 마이크 권한은 macOS 시스템 설정 → 개인정보 보호 및 보안 → 마이크에서 My-bot(개발 실행은 Electron/터미널)을 허용하세요.`);
      if (callRef.current) { callRef.current.muted = true; setCall({ ...callRef.current }); showPhase('muted'); void api(`/api/voice/calls/${callRef.current.id}`, { ...json({ muted: true }), method: 'PATCH' }).catch(report); }
      else showPhase('idle');
    }
  }
  async function transcribe(audio: Blob, mode: 'call' | 'dictation', token: number, echoCandidate: boolean) {
    const item = callRef.current, controller = new AbortController();
    sttRequest.current?.abort(); sttRequest.current = controller; showPhase('transcribing');
    try {
      const result = await api<{ text: string }>(`/api/voice/transcriptions?sessionId=${encodeURIComponent(sessionId)}&language=${settings.current.language}&recording=${settings.current.recording}${item ? `&callId=${item.id}` : ''}`, { method: 'POST', headers: { 'Content-Type': 'audio/wav' }, body: audio, signal: controller.signal });
      if (!live.current || token !== epoch.current || controller.signal.aborted) return;
      const text = result.text.trim();
      const normalize = (value: string) => value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
      const recognized = normalize(text), previous = normalize(spoken.current.text);
      if (echoCandidate && Date.now() - spoken.current.at < 10000 && recognized.length >= 8 && previous.includes(recognized)) { setNotice('재생 음성과 같은 입력이 감지되어 에코로 제외했습니다. 헤드폰 사용을 권장합니다.'); showPhase('listening'); return; }
      setTranscript(text); void history().catch(report);
      if (mode === 'dictation') { if (text) dictationCallback.current?.(text); showPhase('idle'); return; }
      if (!text || !item || item.id !== callRef.current?.id || item.muted) { showPhase(item?.muted ? 'muted' : 'listening'); return; }
      await stopping.current;
      if (token !== epoch.current || !live.current) return;
      submitting.current = true; showPhase('waiting');
      const resultTurn = await api<{ turnId: string }>(`/api/voice/calls/${item.id}/turns`, json({ text }));
      submitting.current = false;
      if (token !== epoch.current || !live.current) { await stopTurn(resultTurn.turnId); return; }
      ownedTurn.current = resultTurn.turnId;
      flushSpeech(resultTurn.turnId, false);
      const final = completed.current.get(resultTurn.turnId); if (final) finishTurn(final);
    } catch (cause) {
      submitting.current = false;
      if (live.current && token === epoch.current && !controller.signal.aborted) { report(cause); showPhase(callRef.current?.muted ? 'muted' : callRef.current ? 'listening' : 'idle'); }
    } finally { if (sttRequest.current === controller) sttRequest.current = null; }
  }
  function flushSpeech(turnId: string, final: boolean) {
    if (turnId !== ownedTurn.current || !callRef.current) return;
    for (const item of messages.current.get(turnId)?.values() || []) {
      if (item.revised) continue;
      if (!item.text.startsWith(item.emitted)) { item.revised = true; setNotice('이미 읽은 부분이 모델에 의해 수정되었습니다. 중복 읽기 없이 최종 텍스트를 기록합니다.'); continue; }
      let rest = item.text.slice(item.emitted.length);
      while (rest) {
        const boundary = /[.!?。！？\n](?:\s|$)/.exec(rest);
        let size = boundary ? boundary.index + boundary[0].length : final ? rest.length : rest.length >= 180 ? Math.max(rest.lastIndexOf(' ', 180), 120) : 0;
        size = Math.min(size, 1000);
        if (!size) break;
        const chunk = rest.slice(0, size);
        item.emitted += chunk; rest = rest.slice(size);
        if (chunk.trim()) speechQueue.current.push(chunk.trim());
      }
    }
    if (speechQueue.current.reduce((size, text) => size + text.length, 0) > 24000) { speechQueue.current = []; setError('읽기 대기열이 너무 길어 음성 출력을 중지했습니다. 전체 답변은 대화에 보존됩니다.'); return; }
    void drainSpeech();
  }
  async function drainSpeech() {
    const token = epoch.current;
    if (speakerTask.current === token || !callRef.current) return;
    speakerTask.current = token;
    try {
      while (speechQueue.current.length && token === epoch.current && callRef.current && live.current) {
        const text = speechQueue.current.shift()!, item = callRef.current, selected = settings.current;
        let clip: VoiceClip | undefined;
        showPhase('speaking');
        try {
          if (selected.voice.startsWith('native:')) {
            const controller = new AbortController(); ttsRequest.current = controller;
            const result = await api<{ clip: VoiceClip; audioUrl: string }>('/api/voice/speech/clips', { ...json({ sessionId, callId: item.id, text, voice: selected.voice.slice(7), rate: selected.rate }), signal: controller.signal });
            clip = result.clip; if (ttsRequest.current === controller) ttsRequest.current = null;
            if (!live.current || token !== epoch.current) continue;
            const audio = new Audio(result.audioUrl); playback.current = audio;
            spoken.current = { text, at: Date.now() }; playing.current = true; outputSince.current = performance.now();
            await new Promise<void>((resolve, reject) => {
              const release = () => { audio.onended = null; audio.onerror = null; resolve(); };
              releasePlayback.current = release; audio.onended = release; audio.onerror = () => reject(new Error('음성 클립을 재생하지 못했습니다.'));
              void audio.play().catch(reject);
            });
          } else {
            const choice = window.speechSynthesis?.getVoices().find(value => value.voiceURI === selected.voice.slice(8));
            if (!choice) throw new Error('선택한 브라우저 음성을 사용할 수 없습니다.');
            spoken.current = { text, at: Date.now() }; playing.current = true; outputSince.current = performance.now();
            await new Promise<void>((resolve, reject) => {
              const utterance = new SpeechSynthesisUtterance(text); utterance.voice = choice; utterance.lang = choice.lang; utterance.rate = selected.rate;
              releasePlayback.current = resolve; utterance.onend = () => resolve(); utterance.onerror = event => event.error === 'canceled' || event.error === 'interrupted' ? resolve() : reject(new Error(event.error));
              window.speechSynthesis.speak(utterance);
            });
          }
        } finally {
          if (clip && !clip.retained) void api(`/api/voice/clips/${clip.id}`, { method: 'DELETE' }).catch(() => undefined);
          if (token === epoch.current) { playing.current = false; playback.current = null; releasePlayback.current = null; }
          if (clip?.retained && live.current) void history().catch(report);
        }
      }
    } catch (cause) { if (token === epoch.current && live.current) { report(cause); speechQueue.current = []; } }
    finally { if (speakerTask.current === token) { speakerTask.current = null; if (callRef.current) showPhase(callRef.current.muted ? 'muted' : ownedTurn.current ? 'waiting' : 'listening'); } }
  }
  function finishTurn(event: SessionEvent) {
    if (event.turnId !== ownedTurn.current || event.type !== 'status') return;
    if (event.status === 'completed') flushSpeech(event.turnId, true);
    else { cancelOutput(); if (event.status === 'failed') setError('응답에 실패했습니다. 대화 기록을 확인하세요.'); }
    const text = [...(messages.current.get(event.turnId)?.values() || [])].map(item => item.text).join('\n\n');
    if (text) setTranscript(text);
    ownedTurn.current = null; void history().catch(report);
    if (!playing.current && speakerTask.current === null) showPhase(callRef.current?.muted ? 'muted' : 'listening');
  }
  async function startCall() {
    if (!eventsReady.current) { setError('대화 이벤트 연결이 준비된 후 다시 시도하세요.'); return; }
    if (!settings.current.enabled) return;
    setError(''); setNotice(''); interruptOwned(); closeMicrophone(); showPhase('permission');
    const token = epoch.current;
    try {
      const item = await api<VoiceCall>('/api/voice/calls', json({ sessionId, recording: settings.current.recording }));
      if (!live.current || token !== epoch.current) { await api(`/api/voice/calls/${item.id}`, { method: 'DELETE' }); return; }
      callRef.current = item; setCall(item); messages.current.clear(); completed.current.clear();
      await startCapture('call');
    } catch (cause) { report(cause); showPhase('idle'); }
  }
  async function dictate() {
    if (callRef.current) return;
    if (capture.current) { capture.current.finish(); return; }
    epoch.current++; setError(''); await startCapture('dictation');
  }
  async function saveSpeech(patch: Partial<Preferences['speech']>) {
    try {
      const result = await api<Preferences>('/api/preferences', { ...json({ speech: patch }), method: 'PATCH' });
      window.dispatchEvent(new CustomEvent('my-bot:preferences', { detail: result }));
    } catch (cause) { report(cause); }
  }
  async function setup(kind: 'engine' | 'model') {
    setSetupPending(true); setError('');
    try { await api(`/api/voice/setup/${kind}`, { method: 'POST' }); await refreshStatus(); }
    catch (cause) { report(cause); } finally { setSetupPending(false); }
  }
  useEffect(() => {
    live.current = true; eventsReady.current = false;
    let disposed = false, source: EventSource | undefined;
    const apply = (preferences: Preferences) => {
      if (disposed) return;
      setEnabled(preferences.speech.enabled);
      const lang = preferences.speech.language.split('-')[0];
      if (voiceLanguages.some(([id]) => id === lang)) setLanguage(lang);
      setVoice(/^(native|browser):/.test(preferences.speech.voice) ? preferences.speech.voice : `native:${preferences.speech.voice}`);
      setRate(preferences.speech.rate);
      if (!preferences.speech.enabled) void endCall();
    };
    const preferences = (event: Event) => apply((event as CustomEvent<Preferences>).detail);
    const voices = () => setBrowserVoices(window.speechSynthesis?.getVoices() || []);
    window.addEventListener('my-bot:preferences', preferences); window.speechSynthesis?.addEventListener('voiceschanged', voices); voices();
    void api<Preferences>('/api/preferences').then(apply).catch(report); void refreshStatus().catch(report); void history().catch(report);
    void api<SessionDetail>(`/api/sessions/${encodeURIComponent(sessionId)}`).then(detail => {
      if (disposed) return;
      const cursor = detail.events.reduce((value, item) => Math.max(value, item.id), 0);
      source = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/events?after=${cursor}`);
      source.onopen = () => { eventsReady.current = true; setConnection(''); };
      source.onerror = () => { eventsReady.current = false; setConnection('대화 이벤트에 다시 연결 중입니다. 마이크 중지/통화 종료는 계속 사용할 수 있습니다.'); };
      source.onmessage = payload => {
        if (disposed || !callRef.current) return;
        try {
          const event = JSON.parse(payload.data) as SessionEvent;
          if (seen.current.has(event.id)) return; seen.current.add(event.id);
          if (seen.current.size > 5000) seen.current.delete(seen.current.values().next().value!);
          if (event.type === 'user' && event.turnId !== ownedTurn.current && !submitting.current
            && (ownedTurn.current || playing.current || speakerTask.current !== null || sttRequest.current)) interruptOwned();
          if (event.type === 'text') {
            let turn = messages.current.get(event.turnId);
            if (!turn) { turn = new Map(); messages.current.set(event.turnId, turn); if (messages.current.size > 20) messages.current.delete(messages.current.keys().next().value!); }
            let item = turn.get(event.messageId);
            if (!item) { item = { text: '', emitted: '', revised: false }; turn.set(event.messageId, item); }
            item.text = event.mode === 'replace' ? event.text : item.text + event.text;
            if (event.turnId === ownedTurn.current) flushSpeech(event.turnId, false);
          }
          if (event.type === 'status' && ['completed', 'failed', 'cancelled'].includes(event.status)) {
            completed.current.set(event.turnId, event); if (completed.current.size > 20) completed.current.delete(completed.current.keys().next().value!);
            if (!submitting.current) finishTurn(event);
          }
        } catch (cause) { report(cause); }
      };
    }).catch(report);
    const timer = window.setInterval(() => {
      void refreshStatus().catch(report);
      const item = callRef.current;
      if (item) void api(`/api/voice/calls/${item.id}`, { ...json({}), method: 'PATCH' }).catch(cause => { report(cause); void endCall(); });
    }, 10000);
    const sensitive = (event: FocusEvent) => { if (sensitiveField(event.target) && media.current) { void mute(true); setNotice('비밀 정보 입력 중에는 녹음하지 않습니다.'); } };
    const toggle = () => { if (callRef.current) void mute(!callRef.current.muted); else void dictate(); };
    const stop = () => { void endCall(); };
    const unload = () => { void endCall(); };
    document.addEventListener('focusin', sensitive); window.addEventListener('mybot:voice-toggle', toggle); window.addEventListener('mybot:voice-stop', stop); window.addEventListener('pagehide', unload);
    return () => {
      disposed = true; live.current = false; source?.close(); window.clearInterval(timer);
      window.removeEventListener('my-bot:preferences', preferences); window.speechSynthesis?.removeEventListener('voiceschanged', voices);
      document.removeEventListener('focusin', sensitive); window.removeEventListener('mybot:voice-toggle', toggle); window.removeEventListener('mybot:voice-stop', stop); window.removeEventListener('pagehide', unload);
      void endCall(); messages.current.clear(); completed.current.clear(); seen.current.clear();
      setCall(null); setPhase('idle'); setMicrophoneOn(false); setTranscript(''); setClips([]); setRecords([]);
    };
  }, [sessionId]);
  useEffect(() => {
    if (status && !status.nativeTts && voice.startsWith('native:') && browserVoices.length) setVoice(`browser:${browserVoices[0].voiceURI}`);
  }, [status?.nativeTts, voice, browserVoices]);
  const ready = enabled && status?.engineReady && status.modelReady;
  const busySetup = setupPending || status?.setup.state === 'installing' || status?.setup.state === 'downloading';
  const otherCall = status?.activeCall && status.activeCall.id !== call?.id;
  return <section className="gk voice-panel" aria-label="로컬 음성 대화">
    <div className="voice-heading"><strong>로컬 STT + 스트리밍 TTS</strong><span role="status">{labels[phase]} · 마이크 {microphoneOn ? '켜짐' : '꺼짐'}</span><meter aria-label="마이크 입력 음량" min={0} max={1} value={level} /></div>
    <p className="voice-hint">Claude/Codex 텍스트 SDK를 사용하는 로컬 음성 대화입니다. 모델의 원래 실시간 오디오 프로토콜이 아닙니다. 응답 생성·재생 중에도 마이크가 켜져 있으며, 새 발화를 감지하면 이 통화의 응답과 음성만 중단합니다. 에코 오감지를 줄이려면 헤드폰을 사용하세요.</p>
    <p className="voice-hint">받아쓰기는 입력란에만 삽입합니다. 통화 텍스트는 선택한 모델로 전송·기록됩니다. 비밀 정보는 말하지 마세요. 마이크 권한은 macOS 개인정보 보호 및 보안 → 마이크에서 관리합니다.</p>
    {!enabled && <p>환경설정에서 음성 기능이 꺼져 있습니다.</p>}
    {(!status?.engineReady || !status.modelReady) && <div className="voice-setup"><p>whisper.cpp + 다국어 base 모델 (148 MB), 최초 설치에만 인터넷이 필요합니다.</p>
      {!status?.engineReady && <button type="button" disabled={busySetup || !status?.canInstall} onClick={() => void setup('engine')}>Homebrew로 엔진 설치</button>}
      {!status?.modelReady && <button type="button" disabled={busySetup} onClick={() => void setup('model')}>다국어 모델 다운로드</button>}
      {status && !status.canInstall && !status.engineReady && <p>whisper-cli를 설치하고 MYBOT_WHISPER_BIN에 절대 경로를 설정하세요.</p>}</div>}
    {busySetup && <p role="status">{status?.setup.state === 'installing' ? '엔진 설치 중…' : `모델 다운로드 ${Math.round((status?.setup.bytes || 0) / 1048576)} / 141 MiB`} <button type="button" onClick={() => void api('/api/voice/setup', { method: 'DELETE' }).then(refreshStatus).catch(report)}>설정 취소</button></p>}
    {status?.setup.error && <p role="alert">{status.setup.error}</p>}
    <div className="voice-options">
      <label>인식 언어<select value={language} onChange={event => { setLanguage(event.target.value); void saveSpeech({ language: event.target.value }); }}>{voiceLanguages.map(([id, name]) => <option key={id} value={id}>{name}</option>)}</select></label>
      <label>읽기 음성<select value={voice} disabled={Boolean(call)} onChange={event => { setVoice(event.target.value); void saveSpeech({ voice: event.target.value }); }}>
        {status?.nativeTts && <><option value="native:">macOS 기본 음성</option>{status.voices.map(item => <option key={item.id} value={`native:${item.id}`}>{item.name} · {item.language}</option>)}</>}
        {browserVoices.map(item => <option key={item.voiceURI} value={`browser:${item.voiceURI}`}>{item.name} · {item.lang} ({item.localService ? '기기' : '온라인'}, 저장 불가)</option>)}</select></label>
      <label>생성 속도<select value={rate} onChange={event => { setRate(Number(event.target.value)); void saveSpeech({ rate: Number(event.target.value) }); }}>{[...new Set([0.5, 0.75, 1, 1.25, 1.5, 2, rate])].sort((a, b) => a - b).map(value => <option key={value} value={value}>{value}×</option>)}</select></label>
    </div>
    <label className="voice-consent"><input type="checkbox" checked={recording} disabled={Boolean(call) || microphoneOn} onChange={event => setRecording(event.target.checked)} /> 이 기기에 실제 오디오 저장에 동의합니다 (최대 256 MiB / 500클립, 기록에서 삭제 가능).</label>
    <p className="voice-hint">{recording ? voice.startsWith('browser:') ? '마이크 오디오만 저장됩니다. 브라우저 합성 음성은 파일로 저장되지 않습니다.' : '마이크 WAV와 생성된 macOS 음성 WAV를 저장합니다. 구간별 실제 재생 시간만 표시하며 단어별 정밀 정렬은 제공하지 않습니다.' : '오디오 보존 꺼짐. 처리용 임시 파일은 처리/재생 후 삭제되며, 재생이 중단된 임시 클립도 10분 안에 삭제됩니다. 텍스트 기록은 유지됩니다.'}</p>
    <div className="voice-controls">
      {!call ? <><button type="button" disabled={!ready || Boolean(otherCall) || !['idle', 'listening'].includes(phase)} onClick={() => void dictate()}>{microphoneOn ? '받아쓰기 완료' : '받아쓰기 시작'}</button><button type="button" disabled={!ready || Boolean(otherCall) || phase !== 'idle' || !status?.nativeTts && !browserVoices.length} onClick={() => void startCall()}>음성 통화 시작</button>{phase !== 'idle' && <button type="button" onClick={() => void endCall()}>취소</button>}</>
        : <><button type="button" aria-pressed={call.muted} onClick={() => void mute(!call.muted)}>{call.muted ? '마이크 켜기' : '마이크 음소거'}</button><button type="button" onClick={() => { interruptOwned(); if (call.muted) void mute(false); }}>답변 끊고 말하기</button><button type="button" disabled={!microphoneOn} onClick={() => capture.current?.finish()}>지금 전송</button><button type="button" onClick={() => void endCall()}>통화 종료</button></>}
      <button type="button" aria-expanded={historyOpen} onClick={() => { setHistoryOpen(!historyOpen); void history().catch(report); }}>음성 기록·재생</button>
    </div>
    {call && <p className="voice-hint">발화 후 약 0.9초 쉬면 전송합니다 (한 발화 최대 30초). 마이크 음소거는 오디오 입력을 완전히 중지합니다. 답변은 완성된 문장/구절부터 읽으며, 이미 읽은 부분이 수정되면 중복 재생하지 않습니다.</p>}
    {otherCall && <p>다른 창에서 통화 중입니다. 해당 창에서 종료하세요 (연결이 끊긴 통화는 45초 후 정리).</p>}
    {connection && <p role="status">{connection}</p>}{notice && <p role="status">{notice}</p>}{error && <p role="alert" className="voice-error">{error}</p>}
    {transcript && <div className="voice-transcript"><strong>최근 음성 텍스트</strong><p>{transcript}</p>{!onDictation && !call && <button type="button" onClick={() => void navigator.clipboard.writeText(transcript).catch(report)}>텍스트 복사</button>}</div>}
    {historyOpen && <><h4>저장된 오디오 · 구간 단위 탐색</h4>{clips.length === 0 && <p>저장 동의 후 녹음된 오디오가 없습니다.</p>}<div className="voice-clips">{clips.map(item => <VoiceClipPlayer key={item.id} clip={item} disabled={Boolean(call) || microphoneOn} onDelete={() => { void api(`/api/voice/clips/${item.id}`, { method: 'DELETE' }).then(history).catch(report); }} />)}</div>
      <details><summary>텍스트 기록 (최근 300개)</summary><ol className="voice-history">{records.map(item => <li key={item.id}><header><strong>{item.role === 'assistant' ? 'My-bot' : item.role === 'dictation' ? '받아쓰기' : '나'}</strong><time>{new Date(item.at).toLocaleString()}</time></header><p>{item.text}</p></li>)}</ol></details></>}
  </section>;
}

function VoiceClipPlayer({ clip, onDelete, disabled }: { clip: VoiceClip; onDelete: () => void; disabled: boolean }) {
  const player = useRef<HTMLAudioElement>(null);
  const [position, setPosition] = useState(0), [speed, setSpeed] = useState(1), [failure, setFailure] = useState('');
  const [seekReady, setSeekReady] = useState(false);
  useEffect(() => { if (disabled) player.current?.pause(); }, [disabled]);
  const seek = (milliseconds: number) => {
    if (!player.current || disabled) return;
    player.current.currentTime = milliseconds / 1000;
    void player.current.play().catch(cause => setFailure(errorMessage(cause)));
  };
  return <article className="voice-clip"><header><strong>{clip.role === 'assistant' ? 'My-bot 생성 음성' : '마이크 녹음'}</strong> <time>{new Date(clip.at).toLocaleString()}</time> · {(clip.durationMs / 1000).toFixed(1)}초 <button type="button" onClick={() => { player.current?.pause(); onDelete(); }}>오디오 삭제</button></header>
    <audio ref={player} controls={!disabled} preload="metadata" src={`/api/voice/clips/${clip.id}/audio`} onLoadedMetadata={() => setSeekReady(true)} onTimeUpdate={() => setPosition((player.current?.currentTime || 0) * 1000)} onError={() => setFailure('오디오 파일을 재생하지 못했습니다.')} />
    {disabled && <p>녹음/통화를 종료한 뒤 기록을 재생할 수 있습니다.</p>}
    <label>재생 속도 <select value={speed} onChange={event => { const value = Number(event.target.value); setSpeed(value); if (player.current) player.current.playbackRate = value; }}>{[0.5, 0.75, 1, 1.25, 1.5, 2].map(value => <option key={value} value={value}>{value}×</option>)}</select></label>
    <div className="voice-segments">{clip.segments.length ? clip.segments.map((segment, index) => <button type="button" key={index} disabled={disabled || !seekReady} className={seekReady && position >= segment.startMs && position < segment.endMs ? 'current' : ''} onClick={() => seek(segment.startMs)}><time>{(segment.startMs / 1000).toFixed(1)}s</time> {segment.text}</button>) : <p>{clip.text}</p>}</div>
    <small>{clip.role === 'assistant' ? '생성 WAV에서 측정한 문장/구절 경계입니다. 단어별 타임스탬프가 아닙니다.' : clip.segments.length ? 'Whisper가 반환한 음성 구간 타임스탬프입니다. 단어별 정밀 정렬이 아닙니다.' : '인식 엔진이 신뢰 가능한 구간 경계를 반환하지 않아 텍스트 탐색은 제공하지 않습니다.'}</small>
    {failure && <p role="alert">{failure}</p>}
  </article>;
}

/** Mount once in the main shell; explicit calls own their own speech lifecycle. */
export function VoiceAutoReader({ sessionId }: { sessionId: string | null }) {
  const [error, setError] = useState('');
  const [reading, setReading] = useState(false);
  const cancelReading = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!sessionId) return;
    let disposed = false, stream: EventSource | undefined, controller: AbortController | undefined;
    let preferences: Preferences | undefined, speaking = false, serial = 0;
    const seen = new Set<string>();
    const cancel = () => { serial++; controller?.abort(); if (speaking) window.speechSynthesis?.cancel(); speaking = false; if (!disposed) setReading(false); };
    cancelReading.current = cancel;
    const apply = (value: Preferences) => { preferences = value; if (!value.speech.enabled || !value.speech.autoSpeak) cancel(); };
    const preferenceEvent = (event: Event) => apply((event as CustomEvent<Preferences>).detail);
    const readReply = async (turnId: string) => {
      if (!preferences?.speech.enabled || !preferences.speech.autoSpeak || seen.has(turnId)) return;
      seen.add(turnId); if (seen.size > 100) seen.delete(seen.values().next().value!);
      let token = serial;
      try {
        // 404: the turn produced no readable reply (e.g. it ended before any text); nothing to read, not an error.
        const response = await fetch(`/api/voice/replies/${encodeURIComponent(turnId)}?sessionId=${encodeURIComponent(sessionId)}`);
        if (response.status === 404) return;
        if (!response.ok) throw new Error(((await response.json().catch(() => null)) as { error?: string } | null)?.error || `HTTP ${response.status}`);
        const reply = await response.json() as { text: string; voice: boolean; tooLong: boolean };
        const status = await api<VoiceSetup>('/api/voice/status');
        if (disposed || token !== serial || status.activeCall || reply.voice || !preferences?.speech.enabled || !preferences.speech.autoSpeak) return;
        if (reply.tooLong) { setError('답변이 너무 길어 자동 읽기를 건너뛰었습니다 (최대 24,000자).'); return; }
        if (!reply.text) return;
        cancel(); token = serial; setError(''); speaking = true; setReading(true);
        const chosen = preferences.speech.voice, rate = preferences.speech.rate;
        if (status.nativeTts && !chosen.startsWith('browser:')) {
          controller = new AbortController();
          const language = preferences.speech.language.split('-')[0];
          const nativeVoice = chosen.replace(/^native:/, '') || status.voices.find(item => item.language.startsWith(language))?.id || '';
          await api('/api/voice/speech', { ...json({ sessionId, text: reply.text, voice: nativeVoice, rate }), signal: controller.signal });
        } else {
          if (!window.speechSynthesis) throw new Error('이 브라우저에는 음성 합성 기능이 없습니다.');
          const voices = window.speechSynthesis.getVoices();
          const selected = chosen.startsWith('browser:')
            ? voices.find(item => item.voiceURI === chosen.slice(8))
            : voices.find(item => item.lang.startsWith(preferences!.speech.language.split('-')[0]) && item.localService);
          if (!selected) throw new Error('환경설정 또는 음성 패널에서 사용 가능한 읽기 음성을 선택하세요.');
          await new Promise<void>((resolve, reject) => {
            const item = new SpeechSynthesisUtterance(reply.text);
            item.voice = selected; item.lang = selected.lang; item.rate = rate;
            item.onend = () => resolve();
            item.onerror = event => event.error === 'canceled' || event.error === 'interrupted' ? resolve() : reject(new Error(`음성 출력 실패: ${event.error}`));
            window.speechSynthesis.speak(item);
          });
        }
      } catch (cause) {
        if (!disposed && token === serial && !(cause instanceof DOMException && cause.name === 'AbortError')) setError(errorMessage(cause));
      } finally { if (token === serial) { speaking = false; if (!disposed) setReading(false); } }
    };
    const connect = async () => {
      try {
        const [value, detail] = await Promise.all([
          api<Preferences>('/api/preferences'),
          api<SessionDetail>(`/api/sessions/${encodeURIComponent(sessionId)}`),
        ]);
        if (disposed) return;
        apply(value);
        const cursor = detail.events.reduce((max, event) => Math.max(max, event.id), 0);
        stream = new EventSource(`/api/sessions/${encodeURIComponent(sessionId)}/events?after=${cursor}`);
        stream.onmessage = message => {
          if (disposed) return;
          try { const event = JSON.parse(message.data) as SessionEvent; if (event.type === 'status' && event.status === 'completed') void readReply(event.turnId); }
          catch { setError('자동 읽기 이벤트를 처리하지 못했습니다.'); }
        };
      } catch (cause) {
        // A deleted or not-yet-created conversation has nothing to read aloud; that is not an error to show.
        if (!disposed && !(cause instanceof ApiError && cause.status === 404)) setError(errorMessage(cause));
      }
    };
    window.addEventListener('my-bot:preferences', preferenceEvent);
    void connect();
    return () => { disposed = true; stream?.close(); cancel(); cancelReading.current = null; setReading(false); window.removeEventListener('my-bot:preferences', preferenceEvent); };
  }, [sessionId]);
  if (!reading && !error) return null;
  return <div className="voice-auto-toast" role="status">
    {reading && <><Icon name="speaker-waves" size={16} /><span>자동 읽기 중</span><button type="button" className="sand-button" data-variant="ghost" onClick={() => cancelReading.current?.()}>중지</button></>}
    {error && <><p role="alert">자동 읽기: {error}</p><button type="button" className="sand-icon-button" aria-label="닫기" onClick={() => setError('')}><Icon name="close" size={14} /></button></>}
  </div>;
}
