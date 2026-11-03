import type { NotificationTone } from './preferences.js';

export type SynthesizedTone = Exclude<NotificationTone, 'system'>;
export const toneLabels: Record<NotificationTone, { ko: string; en: string }> = {
  system: { ko: '시스템 기본 알림음', en: 'System default' },
  chime: { ko: '차임', en: 'Chime' },
  bell: { ko: '벨', en: 'Bell' },
  pop: { ko: '팝', en: 'Pop' },
  marimba: { ko: '마림바', en: 'Marimba' },
  soft: { ko: '부드러운 음', en: 'Soft' },
};

interface Note { at: number; frequency: number; duration: number; gain: number; partials: readonly (readonly [number, number])[]; decay: number; attack: number }

// Each tone is a short sequence of additive-synthesis notes generated here; no recorded or third-party audio is used.
const tones: Record<SynthesizedTone, readonly Note[]> = {
  chime: [
    { at: 0, frequency: 1046.5, duration: 0.7, gain: 0.45, partials: [[1, 1], [2, 0.25], [3, 0.08]], decay: 5, attack: 0.005 },
    { at: 0.14, frequency: 1568, duration: 0.8, gain: 0.4, partials: [[1, 1], [2, 0.2]], decay: 4.5, attack: 0.005 },
  ],
  bell: [
    { at: 0, frequency: 880, duration: 1.1, gain: 0.5, partials: [[1, 1], [2.76, 0.45], [5.4, 0.2], [8.93, 0.08]], decay: 3.2, attack: 0.002 },
  ],
  pop: [
    { at: 0, frequency: 620, duration: 0.12, gain: 0.6, partials: [[1, 1], [1.5, 0.3]], decay: 28, attack: 0.002 },
    { at: 0.09, frequency: 930, duration: 0.14, gain: 0.5, partials: [[1, 1], [1.5, 0.25]], decay: 24, attack: 0.002 },
  ],
  marimba: [
    { at: 0, frequency: 523.25, duration: 0.45, gain: 0.5, partials: [[1, 1], [4, 0.35], [10, 0.06]], decay: 9, attack: 0.002 },
    { at: 0.12, frequency: 659.25, duration: 0.45, gain: 0.45, partials: [[1, 1], [4, 0.3], [10, 0.05]], decay: 9, attack: 0.002 },
    { at: 0.24, frequency: 783.99, duration: 0.6, gain: 0.45, partials: [[1, 1], [4, 0.3], [10, 0.05]], decay: 7, attack: 0.002 },
  ],
  soft: [
    { at: 0, frequency: 587.33, duration: 0.9, gain: 0.35, partials: [[1, 1], [2, 0.1]], decay: 3, attack: 0.06 },
    { at: 0.18, frequency: 880, duration: 0.9, gain: 0.3, partials: [[1, 1], [2, 0.08]], decay: 3, attack: 0.06 },
  ],
};

/** Renders a tone as a 16-bit mono 44.1 kHz PCM WAV file. */
export function synthesizeTone(tone: SynthesizedTone): Uint8Array<ArrayBuffer> {
  const rate = 44100;
  const notes = tones[tone];
  const length = Math.ceil(rate * Math.max(...notes.map(note => note.at + note.duration)));
  const mix = new Float32Array(length);
  for (const note of notes) {
    const start = Math.floor(note.at * rate);
    const count = Math.floor(note.duration * rate);
    for (let index = 0; index < count && start + index < length; index++) {
      const time = index / rate;
      const envelope = Math.min(1, time / note.attack) * Math.exp(-note.decay * time) * Math.min(1, (note.duration - time) / 0.02);
      let sample = 0;
      for (const [ratio, weight] of note.partials) sample += weight * Math.sin(2 * Math.PI * note.frequency * ratio * time);
      mix[start + index] += note.gain * envelope * sample;
    }
  }
  const peak = mix.reduce((max, value) => Math.max(max, Math.abs(value)), 0) || 1;
  const scale = Math.min(1, 0.8 / peak);
  const bytes = new Uint8Array(44 + length * 2);
  const view = new DataView(bytes.buffer);
  const ascii = (offset: number, value: string) => { for (let index = 0; index < value.length; index++) bytes[offset + index] = value.charCodeAt(index); };
  ascii(0, 'RIFF'); view.setUint32(4, 36 + length * 2, true); ascii(8, 'WAVE');
  ascii(12, 'fmt '); view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true);
  view.setUint32(24, rate, true); view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true);
  ascii(36, 'data'); view.setUint32(40, length * 2, true);
  for (let index = 0; index < length; index++) view.setInt16(44 + index * 2, Math.round(Math.max(-1, Math.min(1, mix[index] * scale)) * 32767), true);
  return bytes;
}
