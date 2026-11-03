export interface VoiceChoice { id: string; name: string; language: string }
export interface VoiceSetup {
  engineReady: boolean;
  modelReady: boolean;
  canInstall: boolean;
  nativeTts: boolean;
  voices: VoiceChoice[];
  setup: { state: 'idle' | 'installing' | 'downloading' | 'ready' | 'failed' | 'cancelled'; bytes: number; total: number; error?: string };
  activeCall: { id: string; sessionId: string } | null;
}
export interface VoiceRecord { id: number; callId: string | null; role: 'user' | 'assistant' | 'dictation'; text: string; turnId: string | null; at: string }
export interface VoiceSegment { text: string; startMs: number; endMs: number }
export interface VoiceClip {
  id: string; sessionId: string; callId: string | null; role: 'user' | 'assistant' | 'dictation';
  text: string; durationMs: number; segments: VoiceSegment[]; at: string; retained: boolean;
}
export interface VoiceCall { id: string; sessionId: string; startedAt: string; endedAt: string | null; muted: boolean; recording: boolean; records: VoiceRecord[] }
export const voiceLanguages = [
  ['auto', '자동 감지'], ['ko', '한국어'], ['en', 'English'], ['ja', '日本語'], ['zh', '中文'],
  ['es', 'Español'], ['fr', 'Français'], ['de', 'Deutsch'], ['it', 'Italiano'], ['pt', 'Português'],
  ['ru', 'Русский'], ['ar', 'العربية'], ['hi', 'हिन्दी'], ['vi', 'Tiếng Việt'],
] as const;
