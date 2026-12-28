import assert from 'node:assert/strict';
import test from 'node:test';
import { BUILTIN_SKILLS } from './builtin-skills.js';
import { doorayMailTurnInstructions } from './dooray.js';
import { createDoorayTools, type DoorayToolHost } from './dooray-tools.js';
import type { FeatureContext } from './feature-context.js';

const skills = new Map(BUILTIN_SKILLS.map(skill => [skill.name, skill]));

interface SchemaProperty {
  type?: string;
  minimum?: number;
  maximum?: number;
  items?: { type?: string; enum?: string[]; maxItems?: number };
}

function schema(name: string): { required?: string[]; properties: Record<string, SchemaProperty> } {
  const tool = createDoorayTools({ context: {} as FeatureContext } as DoorayToolHost).find(item => item.name === name);
  assert.ok(tool, `expected Dooray tool ${name}`);
  return {
    required: tool.inputSchema.required as string[] | undefined,
    properties: tool.inputSchema.properties as Record<string, SchemaProperty>,
  };
}

test('seven builtin instructions preserve their procedures and name the real inputs', () => {
  assert.deepEqual([...skills.keys()], ['report', 'research', 'verify', 'hwp', 'dooray', 'mail', 'form']);

  const report = skills.get('report')!.instructions;
  assert.match(report, /deep_search\(\{question, koreanQueries, englishQueries\}\)/);
  assert.match(report, /verify_sources\(\{sources: \[\{url, title, quote\}, \.\.\.\]\}\)/);
  assert.match(report, /hwp_report\(filename, title, blocks\)/);
  assert.match(report, /deliverables\[\]\.ref/);

  const research = skills.get('research')!.instructions;
  assert.match(research, /deep_search\(\{question, koreanQueries, englishQueries\}\)/);
  assert.match(research, /메일 요청이면 원 공급자 ID\(mailId, gmailMessageId 또는 imapMailKey\)/);

  const verify = skills.get('verify')!.instructions;
  assert.match(verify, /verify_sources\(\{sources: \[\.\.\.\]\}\)/);
  assert.match(verify, /blocked.*미확인/);
  assert.match(verify, /verified, not_found, blocked, quote_not_found, title_mismatch, unreachable/);

  const hwp = skills.get('hwp')!.instructions;
  assert.match(hwp, /hwp_report\(filename, title, blocks\)/);
  assert.match(hwp, /deliverables\[\]\.ref/);

  const form = skills.get('form')!.instructions;
  assert.match(form, /office_inspect\(path, preview:true\)/);
  assert.match(form, /offset=응답의 nextOffset/);

  const mail = skills.get('mail')!.instructions;
  assert.match(mail, /gmail_read\(account, messageId, saveAttachments:true\)/);
  assert.match(mail, /gmail_search\(account, query:"in:sent"\)/);
  assert.doesNotMatch(mail, /항상 dooray_mail_draft/);
  assert.doesNotMatch(report + hwp, /목표 점검이나 출처 검증으로/);
  assert.match(report, /goal_check\(stage: final\).*exhausted/);
  assert.match(mail, /imap_draft\(mailKey, to, subject, body, attachments\)/);
  assert.match(mail, /다른 계정이나 공급자로 읽기·검색·초안을 대체하지 않는다/);
});

test('Dooray skill details map search result IDs to real tool input schemas', () => {
  const prompt = skills.get('dooray')!.instructions;
  assert.match(prompt, /dooray_search\(\{query, scopes\?, size\?, page\?, sinceDays\?\}\)/);
  assert.match(prompt, /dooray_task_get\(\{postId:taskId\}\)/);
  assert.match(prompt, /dooray_wiki_get\(\{url\}\)/);
  assert.match(prompt, /dooray_drive_download\(\{files:\[fileId\]\}\)/);

  const search = schema('dooray_search');
  assert.deepEqual(search.required, ['query']);
  assert.deepEqual(search.properties.scopes?.items?.enum, ['mail', 'tasks', 'wiki', 'drive']);
  assert.equal(search.properties.size?.maximum, 20);
  assert.equal(search.properties.page?.maximum, 20);
  assert.equal(search.properties.sinceDays?.maximum, 3650);

  assert.deepEqual(schema('dooray_mail_read').required, ['mailId']);
  assert.deepEqual(schema('dooray_task_get').required, ['postId']);
  assert.deepEqual(schema('dooray_drive_download').required, ['files']);
  const wiki = schema('dooray_wiki_get');
  assert.equal(wiki.properties.url?.type, 'string');
  assert.equal(wiki.properties.pageId?.type, 'string');
});

test('received Dooray mail instructions keep the workflow without forcing skills_use', () => {
  const prompt = doorayMailTurnInstructions('5000000000000000001');
  assert.match(prompt, /dooray_mail_read with mailId "5000000000000000001"/);
  assert.match(prompt, /goal_set \(mailId "5000000000000000001", request, deliverable, criteria\)/);
  assert.match(prompt, /dooray_mail_draft \(replyToMailId "5000000000000000001", deliverables attached\)/);
  assert.match(prompt, /goal_check \(stage: plan, evidence, draft, final\)/);
  assert.match(prompt, /Sending is not available in this turn/);
  assert.doesNotMatch(prompt, /skills_use|\/mail skill/);
});
