/** Where a chat was compacted and what the model was given instead, read from the Harness's own session log (no running Harness needed). */
import { createReadStream, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createZstdDecompress } from 'node:zlib';

const LOG_NAME = 'session.v4.jsonl.zstd';

function sessionLog(home, sessionId) {
  if (!/^[a-z0-9-]+$/i.test(sessionId)) return null;
  const root = join(home, 'sessions');
  if (!existsSync(root)) return null;
  for (const workspace of readdirSync(root)) {
    const file = join(root, workspace, sessionId, LOG_NAME);
    if (existsSync(file)) return file;
  }
  return null;
}

/** Only what the positions need is kept, so a long log does not stay in memory. */
export function keptEvent(event) {
  const { type, seq, time, data, surfaceOp } = event ?? {};
  if (type === 'user/message') return { type, seq, time, surfaceOp, source: data?.source };
  if (type === 'assistant/message' || type === 'tool/result' || type === 'turn/end') return { type, seq, surfaceOp };
  if (type === 'compaction/summary') return { type, seq, compactionId: data.compactionId, tokens: data.shadowedTokenCount,
    text: (data.summary ?? []).filter(block => block.type === 'text').map(block => block.text).join('\n\n') };
  return null;
}

async function readEvents(file) {
  const events = [];
  const source = createReadStream(file);
  const plain = createZstdDecompress();
  source.on('error', error => plain.destroy(error));
  try {
    for await (const line of createInterface({ input: source.pipe(plain), crlfDelay: Infinity })) {
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const kept = keptEvent(event);
      if (kept) events.push(kept);
    }
  } catch (error) {
    // The Harness may be appending right now: everything before the unfinished end is valid.
    if (!events.length) throw error;
  } finally { source.destroy(); plain.destroy(); }
  return events;
}

/**
 * One entry per summary, oldest first. `requestId` is the last prompt the summary covers (of the ones the chat shows), or null when it covers
 * none of them. `partial` means it ends inside the reply to that prompt. `replaced` means a later summary has taken its place.
 */
export function locateCompactions(events, requestIds) {
  const known = new Set(requestIds);
  const bySeq = new Map(events.map(event => [event.seq, event]));
  const replacedSeqs = new Set();
  // A replacement node is appended late but stands where the messages it replaced stood.
  const position = seq => {
    for (let event = bySeq.get(seq); event?.surfaceOp?.op === 'replace' && event.surfaceOp.endSeq < seq; event = bySeq.get(seq)) seq = event.surfaceOp.endSeq;
    return seq;
  };
  const start = seq => {
    for (let event = bySeq.get(seq); event?.surfaceOp?.op === 'replace' && event.surfaceOp.startSeq < seq; event = bySeq.get(seq)) seq = event.surfaceOp.startSeq;
    return seq;
  };
  const prompts = events.filter(event => event.type === 'user/message' && event.source?.kind === 'user' && known.has(event.source.rpcId));
  const checkpoints = events.filter(event => event.source?.kind === 'compact-checkpoint' && event.surfaceOp?.op === 'replace')
    .map(event => ({ event, from: start(event.surfaceOp.startSeq), to: position(event.surfaceOp.endSeq) }));
  checkpoints.forEach((earlier, i) => {
    if (checkpoints.slice(i + 1).some(later => later.from <= earlier.from && later.to >= earlier.to)) replacedSeqs.add(earlier.event.seq);
  });
  return checkpoints.flatMap(({ event, to }) => {
    const summary = events.find(item => item.type === 'compaction/summary' && item.compactionId === event.source.compactionId);
    if (!summary) return [];
    const prompt = prompts.findLast(item => item.seq <= to);
    const end = prompt ? events.find(item => item.type === 'turn/end' && item.seq > prompt.seq)?.seq ?? Infinity : 0;
    const partial = !!prompt && events.some(item => item.seq > to && item.seq < end && item.surfaceOp === 'append' && (item.type === 'assistant/message' || item.type === 'tool/result'));
    return [{ id: String(event.source.compactionId), at: event.time, requestId: prompt?.source.rpcId ?? null, partial, replaced: replacedSeqs.has(event.seq), tokens: summary.tokens ?? null, summary: summary.text }];
  });
}

/**
 * `live` is what the running Harness holds now (its log on disk can lag behind a summary it just wrote; the log wins where both have an event), or null when it is not running.
 * The two are joined by sequence number: the log has the older events the live window no longer reaches.
 */
export async function readCompactions(home, sessionId, requestIds, live = null) {
  const file = sessionLog(home, sessionId);
  const bySeq = new Map((file ? await readEvents(file) : []).map(event => [event.seq, event]));
  // The live view is a projection that can carry the same events in another shape: it only adds what the log does not have yet.
  for (const event of live ?? []) { const kept = keptEvent(event); if (kept && !bySeq.has(kept.seq)) bySeq.set(kept.seq, kept); }
  return locateCompactions([...bySeq.values()].sort((a, b) => a.seq - b.seq), requestIds);
}
