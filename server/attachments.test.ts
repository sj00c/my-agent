import assert from 'node:assert/strict';
import test from 'node:test';
import { attachmentSummary, messagePreviewText, splitAttachments, withAttachments } from '../shared/attachments.js';

test('attached files round-trip between the prompt the model reads and the attachments the chat shows', () => {
  const names = ['pasted-20261126-142300.png', '견적서 (2).xlsx'];
  assert.deepEqual(splitAttachments(withAttachments('이거 정리해줘\n두 줄', names)), { text: '이거 정리해줘\n두 줄', names });
  assert.deepEqual(splitAttachments(withAttachments('', names)), { text: '', names });
  assert.equal(withAttachments('그냥 글', []), '그냥 글');
  assert.deepEqual(splitAttachments('그냥 글'), { text: '그냥 글', names: [] });
  // Only a well-formed trailing block counts; a quoted header in the middle of a message stays text.
  const quoted = 'Attached files (uploaded to the workspace root):\n이건 설명이야';
  assert.deepEqual(splitAttachments(quoted), { text: quoted, names: [] });
  // Windows line endings and a trailing newline are still the same block.
  assert.deepEqual(splitAttachments(`${withAttachments('봐줘\n둘째 줄', names).replace(/\n/g, '\r\n')}\r\n`), { text: '봐줘\n둘째 줄', names });
});

test('previews and quotes name attachments instead of the prompt block', () => {
  assert.equal(attachmentSummary(['a.png', 'b.JPG', 'c.pdf']), '사진 2장 · 파일 1개');
  assert.equal(messagePreviewText(withAttachments('', ['a.webp'])), '사진 1장');
  assert.equal(messagePreviewText(withAttachments('봐줘', ['보고서.hwpx'])), '봐줘 (파일 1개)');
  assert.equal(messagePreviewText('봐줘'), '봐줘');
});
