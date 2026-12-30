const { CodexError } = require('./runtime');
const PREFIX = 'outline-v1:';
function outlineCursor(threadId, cursor, source) {
  if (!cursor) return null;
  return PREFIX + Buffer.from(JSON.stringify({ threadId, cursor, source })).toString('base64url');
}
function parseOutlineCursor(threadId, cursor) {
  if (!cursor) return {};
  try {
    if (typeof cursor !== 'string' || !cursor.startsWith(PREFIX) || cursor.length > 16384) throw Error();
    const value = JSON.parse(Buffer.from(cursor.slice(PREFIX.length), 'base64url').toString());
    if (value.threadId !== threadId || typeof value.cursor !== 'string' || !['desktop', 'daemon'].includes(value.source)) throw Error();
    return value;
  } catch { throw new CodexError('INVALID_ARGUMENT', '对话目录游标无效，请刷新目录'); }
}
function preview(text, limit = 240) {
  const value = String(text || '');
  const request = value.indexOf('\n## My request:\n');
  return (request >= 0 ? value.slice(request + '\n## My request:\n'.length) : value).trim().replace(/\s+/g, ' ').slice(0, limit);
}
function summarizeTurn(turn) {
  const items = turn.items || [];
  const prompt = items.find(item => item.type === 'userMessage');
  const texts = (prompt?.content || []).filter(part => part.type === 'text').map(part => part.text || '');
  const answer = [...items].reverse().find(item => ['agentMessage', 'plan', 'exitedReviewMode'].includes(item.type));
  const text = texts.find(value => !String(value).trim().startsWith('<environment_context>')) || texts[0];
  return { id: turn.id, status: turn.status, startedAt: turn.startedAt ?? null,
    title: preview(text) || (prompt ? '图片或附件对话' : '自动执行'), preview: preview(answer?.text || answer?.review),
    promptId: prompt?.id || null };
}
module.exports = { outlineCursor, parseOutlineCursor, summarizeTurn };
