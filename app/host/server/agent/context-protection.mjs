import { readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';

export const protectedPromptPrefix = 'strata-protected-';

export function protectionAvailable(harnessDir) {
  if (!harnessDir) return false;
  return ['dsh-compaction-basic', 'dsh-compaction-tool-result-pruner', 'dsh-session'].every(name => {
    try {
      const packageDir = join(harnessDir, 'node_modules', '@deepseek-ai', name);
      const version = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')).version;
      return version === '0.2.1-alpha.3' && readFileSync(join(packageDir, 'lib', 'index.js'), 'utf8').includes('/* strata-context-protection-v1 */');
    } catch { return false; }
  });
}

function readIndex(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return {}; throw error; }
}

export function setMessageProtection(path, sessionId, requestId, protectedMessage) {
  const index = readIndex(path);
  const session = Object.hasOwn(index, sessionId) ? index[sessionId] : {};
  const next = { ...index, [sessionId]: { ...session, [requestId]: protectedMessage } };
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(next), { flag: 'wx', mode: 0o600 });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
}

export function harnessProtectionId(path, sessionId, requestId) {
  if (requestId.startsWith(protectedPromptPrefix) || requestId.endsWith(':assistant')) return requestId;
  const index = readIndex(path);
  const tagged = protectedPromptPrefix + requestId;
  return Object.hasOwn(index[sessionId] ?? {}, tagged) ? tagged : requestId;
}

export function isProtectedRequest(path, sessionId, requestId) {
  const index = readIndex(path);
  const session = Object.hasOwn(index, sessionId) ? index[sessionId] : {};
  if (!requestId.startsWith(protectedPromptPrefix) && Object.hasOwn(session, protectedPromptPrefix + requestId)) {
    requestId = protectedPromptPrefix + requestId;
  }
  if (Object.hasOwn(session, requestId)) return session[requestId] === true || Array.isArray(session[requestId]);
  return !requestId.includes(':') && requestId.startsWith(protectedPromptPrefix);
}

export function hasProtectedMessages(path, sessionId) {
  const index = readIndex(path);
  return Object.hasOwn(index, sessionId) && Object.values(index[sessionId]).some(value => value === true || Array.isArray(value));
}

/**
 * Whether a log event is pinned, for any event of the session (also one a summary has replaced), or null with no protection index.
 * Read once per call: the index can change between requests.
 */
export function pinnedEventTest(session, path = process.env.STRATA_CONTEXT_PROTECTION_INDEX) {
  if (!path) return null;
  const index = readIndex(path);
  const overrides = Object.hasOwn(index, session.id) ? index[session.id] : {};
  const replySequences = new Set(Object.values(overrides).filter(Array.isArray).flat());
  return seq => {
    if (replySequences.has(seq)) return true;
    const event = session.eventAt(seq);
    const source = event?.type === 'user/message' ? event.data.source : null;
    const id = source?.kind === 'user' ? source.rpcId : null;
    return typeof id === 'string' && (Object.hasOwn(overrides, id) ? overrides[id] === true : id.startsWith(protectedPromptPrefix));
  };
}

export function protectedSurfaceSequences(session, path = process.env.STRATA_CONTEXT_PROTECTION_INDEX) {
  const pinned = pinnedEventTest(session, path);
  return pinned ? new Set(session.surface.nodes.filter(pinned)) : new Set();
}

// A prompt is found by its original append. One a summary has since replaced can still be pinned: the Harness patch sends a pinned
// original in front of the summary that covers it (dsh-session deriveMessages).
export function findProtectablePrompt(records, requestId) {
  const events = records.filter(record => record.type === 'event').map(record => record.event);
  return events.find(event => event.type === 'user/message' && event.data?.source?.kind === 'user' && [requestId, protectedPromptPrefix + requestId].includes(event.data.source.rpcId)) ?? null;
}

/** A displayed reply can contain several Harness steps. Keep all its original
 * assistant nodes and the tool results owned by those steps as a single pin. */
export function findProtectableReply(records, requestId) {
  const events = records.filter(record => record.type === 'event').map(record => record.event);
  const promptIndex = events.findIndex(event => event.type === 'user/message' && [requestId, protectedPromptPrefix + requestId].includes(event.data.source?.rpcId));
  if (promptIndex < 0) return null;
  const endIndex = events.findIndex((event, i) => i > promptIndex && event.type === 'turn/end');
  if (endIndex < 0) return null;
  const reply = events.slice(promptIndex + 1, endIndex);
  // A steering prompt can make one transcript reply span different inputs.
  if (reply.some(event => event.type === 'user/message' && event.data.source?.kind === 'user')) return null;
  if (!reply.some(event => event.type === 'assistant/message' && event.surfaceOp === 'append')) return null;
  return reply.filter(event => ['assistant/message', 'tool/result'].includes(event.type) && event.surfaceOp === 'append').map(event => event.seq);
}
