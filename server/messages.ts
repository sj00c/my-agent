import { withPageComments } from '../shared/pages.js';
import { automationApi, skillCommand } from './automation.js';
import { FeatureError, route, type FeatureContext } from './feature-context.js';
import { pagesApi } from './pages.js';
import { taskRegistry } from './tasks.js';

export function installMessageRoute(context: FeatureContext) {
  context.app.post('/api/sessions/:id/messages', route(async (req, res) => {
    const sessionId = String(req.params.id);
    const body = req.body as Record<string, unknown> | undefined;
    if (!body || typeof body.text !== 'string' || Object.keys(body).some(key => !['text', 'replyTo', 'mode', 'pageComments'].includes(key))) throw new FeatureError(400, '올바른 메시지 요청이 필요합니다.');
    if (body.replyTo !== undefined && !Number.isSafeInteger(body.replyTo)) throw new FeatureError(400, '올바른 답글 대상을 선택하세요.');
    if (body.mode !== undefined && body.mode !== 'queue' && body.mode !== 'interrupt') throw new FeatureError(400, '올바른 실행 방식을 선택하세요.');
    // Page comments quote outside data, so the turn is untrusted.
    const comments = body.pageComments === undefined ? undefined : pagesApi(context).commentBlocks(sessionId, body.pageComments);
    const prompt = comments ? withPageComments(body.text, comments) : body.text;
    if (comments && prompt.length > 32000) throw new FeatureError(400, '화면 의견을 붙이면 메시지가 32,000자를 넘습니다. 글이나 의견을 줄이세요.');
    const name = skillCommand(prompt)?.[1];
    const skill = name ? automationApi(context).getSkillByName(name) : undefined;
    const selected = skill && (!skill.sessionIds || skill.sessionIds.includes(sessionId)) ? { id: skill.id, updatedAt: skill.updatedAt } : null;
    const submitted = await context.submit(sessionId, prompt, {
      source: 'user', replyTo: body.replyTo as number | undefined, mode: body.mode as 'queue' | 'interrupt' | undefined,
      ...(comments ? { untrustedInput: true } : {}), ...(name ? { skill: selected } : {}),
    });
    taskRegistry(context.store).claimUnboundUploads(sessionId, submitted.turnId);
    res.status(202).json(submitted);
  }));
}
