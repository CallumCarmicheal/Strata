import { protectedPromptPrefix } from './context-protection.mjs';
/** Where a chat was compacted and what the model was given instead, read from the Harness's own session log (no running Harness needed). */
import { existsSync, readdirSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { zstdDecompress } from 'node:zlib';

const unzstd = promisify(zstdDecompress);
const ZSTD_MAGIC = 0xFD2FB528;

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

/**
 * Where each complete frame of the log is. The Harness appends one Zstandard frame per batch, and some Node 24 releases decode only the first
 * frame of such a file, so each frame is decoded on its own. An unfinished last frame (the Harness writing right now) is left out.
 */
export function zstdFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (buffer.length - offset >= 6 && buffer.readUInt32LE(offset) === ZSTD_MAGIC) {
    const start = offset;
    const descriptor = buffer.readUInt8(offset + 4);
    const sizeFlag = descriptor >>> 6, single = (descriptor & 0x20) !== 0, dictionary = descriptor & 0x03;
    offset += 5 + (single ? 0 : 1) + (dictionary === 3 ? 4 : dictionary) + (sizeFlag === 0 ? (single ? 1 : 0) : 1 << sizeFlag);
    for (;;) {
      if (buffer.length - offset < 3) return frames;
      const header = buffer.readUIntLE(offset, 3);
      const type = (header >>> 1) & 0x03;
      if (type === 0x03) return frames;
      offset += 3 + (type === 0x01 ? 1 : header >>> 3);
      if (offset > buffer.length) return frames;
      if (header & 1) break;
    }
    if (descriptor & 0x04) offset += 4;
    if (offset > buffer.length) return frames;
    frames.push(buffer.subarray(start, offset));
  }
  return frames;
}

async function readEvents(file) {
  const events = [];
  for (const frame of zstdFrames(await readFile(file))) {
    let text;
    try { text = (await unzstd(frame)).toString('utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const kept = keptEvent(event);
      if (kept) events.push(kept);
    }
  }
  return events;
}

/**
 * One entry per summary, oldest first. `requestId` is the last prompt the summary covers (of the ones the chat shows), or null when it covers
 * none of them. `partial` means it ends inside the reply to that prompt. `replaced` means a later summary has taken its place.
 */
export function locateCompactions(events, requestIds) {
  const known = new Set(requestIds);
  const knownPrompt = id => known.has(id) ? id : id.startsWith(protectedPromptPrefix) && known.has(id.slice(protectedPromptPrefix.length)) ? id.slice(protectedPromptPrefix.length) : null;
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
  const prompts = events.filter(event => event.type === 'user/message' && event.source?.kind === 'user' && typeof event.source.rpcId === 'string' && knownPrompt(event.source.rpcId));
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
    return [{ id: String(event.source.compactionId), at: event.time, requestId: prompt ? knownPrompt(prompt.source.rpcId) : null, partial, replaced: replacedSeqs.has(event.seq), tokens: summary.tokens ?? null, summary: summary.text }];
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
