import test from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { remarkInlineHtml } from '../web/src/markdown-inline-html.js';

const html = (markdown: string) => renderToStaticMarkup(createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkInlineHtml] }, markdown));

test('<br> in table cells and prose becomes a line break', () => {
  const table = html('| 형태·가격 |\n| --- |\n| - 14일 무료 체험<br>- Pro 월 $200<br/>- Teams 비공개 |');
  assert.match(table, /<td>- 14일 무료 체험<br\/>\n- Pro 월 \$200<br\/>\n- Teams 비공개<\/td>/);
  assert.doesNotMatch(table, /&lt;br/);
  assert.match(html('첫 줄<BR >둘째 줄'), /첫 줄<br\/>\n?둘째 줄/);
});

test('whitelisted inline tags render without attributes; anything else stays literal text', () => {
  assert.match(html('H<sub>2</sub>O, x<sup>2</sup>, <b>굵게</b>'), /H<sub>2<\/sub>O, x<sup>2<\/sup>, <b>굵게<\/b>/);
  const unsafe = html('<b onclick="x()">a</b> <script>alert(1)</script> <img src=x onerror=y>');
  assert.doesNotMatch(unsafe, /<script|<img|<b /, 'tags with attributes and unknown tags are escaped text');
  assert.match(unsafe, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html('<sup>닫히지 않음'), /닫히지 않음/);
});
