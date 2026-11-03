import { useState, type ClipboardEvent, type DragEvent } from 'react';
import { Icon } from './Icon';

const maxBytes = 256 * 1024;
const maxSide = 1024;

const dataUrlBytes = (url: string) => Math.floor((url.length - url.indexOf(',') - 1) * 3 / 4);

/** Decodes any browser-readable image, scales the longest side to ≤1024 px and re-encodes until it fits the 256 KiB server limit. */
async function fitAvatar(file: Blob): Promise<{ url: string; width: number; height: number; bytes: number }> {
  let bitmap: ImageBitmap;
  try { bitmap = await createImageBitmap(file); } catch { throw new Error('이미지를 해석하지 못했습니다. PNG, JPEG, WebP, GIF 등 일반 이미지를 사용하세요.'); }
  try {
    let scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement('canvas');
    const context = canvas.getContext('2d');
    if (!context) throw new Error('이미지를 처리할 수 없습니다.');
    for (let attempt = 0; attempt < 8; attempt++) {
      canvas.width = Math.max(1, Math.round(bitmap.width * scale));
      canvas.height = Math.max(1, Math.round(bitmap.height * scale));
      context.clearRect(0, 0, canvas.width, canvas.height);
      context.imageSmoothingQuality = 'high';
      context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
      for (const quality of [0.92, 0.82, 0.7, 0.55]) {
        const url = canvas.toDataURL('image/webp', quality);
        // Browsers without WebP encoding fall back to PNG; retry as JPEG in that case.
        const encoded = url.startsWith('data:image/webp') ? url : canvas.toDataURL('image/jpeg', quality);
        if (dataUrlBytes(encoded) <= maxBytes) return { url: encoded, width: canvas.width, height: canvas.height, bytes: dataUrlBytes(encoded) };
      }
      scale *= 0.7;
      if (canvas.width < 48) break;
    }
    throw new Error('이미지를 256 KiB 이하로 줄이지 못했습니다. 더 단순한 이미지를 사용하세요.');
  } finally { bitmap.close(); }
}

/** Select, paste or drop an image; the parent shows the returned data URL as a preview until Save. */
export function AvatarInput({ disabled, onAvatar, onError }: { disabled?: boolean; onAvatar: (dataUrl: string) => void; onError: (message: string) => void }) {
  const [status, setStatus] = useState(''); const [dragging, setDragging] = useState(false);
  async function accept(file: Blob | null | undefined) {
    if (!file) return;
    if (!file.type.startsWith('image/')) { onError('이미지 파일만 사용할 수 있습니다.'); return; }
    if (file.size > 40 * 1024 * 1024) { onError('원본 이미지는 40 MiB 이하여야 합니다.'); return; }
    setStatus('이미지를 줄이는 중…');
    try {
      const result = await fitAvatar(file);
      onAvatar(result.url);
      setStatus(`미리보기 ${result.width}×${result.height}px · ${Math.ceil(result.bytes / 1024)} KiB — 설정 저장을 눌러야 적용됩니다.`);
    } catch (reason) { setStatus(''); onError(reason instanceof Error ? reason.message : '이미지를 처리하지 못했습니다.'); }
  }
  const onPaste = (event: ClipboardEvent) => {
    const file = [...event.clipboardData.files].find(item => item.type.startsWith('image/'));
    if (file) { event.preventDefault(); void accept(file); }
  };
  const onDrop = (event: DragEvent) => { event.preventDefault(); setDragging(false); if (!disabled) void accept(event.dataTransfer.files[0]); };
  return <div className={`avatar-input${dragging ? ' dragging' : ''}`} tabIndex={0} role="group" aria-label="아바타 이미지 붙여넣기 또는 끌어놓기"
    onPaste={onPaste} onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={onDrop}>
    <label><Icon name="image" size={14} />이미지 선택<input type="file" accept="image/*" disabled={disabled} onChange={event => { void accept(event.target.files?.[0]); event.target.value = ''; }} /></label>
    <small>여기를 선택한 뒤 붙여넣기(⌘V)하거나 이미지를 끌어다 놓으세요. 긴 변 1024px 이하, 256 KiB 이하로 자동 축소합니다.</small>
    {status && <small role="status">{status}</small>}
  </div>;
}
