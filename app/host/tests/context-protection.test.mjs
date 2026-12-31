import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createAgentBridge } from '../server/agent/agent-bridge.mjs';
import { findProtectablePrompt, protectedSurfaceSequences, protectionAvailable, setMessageProtection } from '../server/agent/context-protection.mjs';
import { startScriptedWorker } from './helpers/scripted-worker.mjs';

const prompt = (seq, rpcId, text = '') => ({ seq, type: 'user/message', surfaceOp: 'append', data: { source: { kind: 'user', rpcId }, message: { role: 'user', content: [{ type: 'text', text }] } } });

test('protection follows stable request and session identity, with durable unpin overrides', () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'strata-pins-unit-'));
  try {
    const path = join(dataDir, 'pins.json');
    const events = [prompt(0, 'strata-protected-admitted'), prompt(1, 'req-existing')];
    const session = { id: 'a', eventAt: seq => events[seq], surface: { nodes: [0, 1] } };
    assert.deepEqual([...protectedSurfaceSequences(session, path)], [0]);
    setMessageProtection(path, 'a', 'req-existing', true);
    setMessageProtection(path, 'a', 'strata-protected-admitted', false);
    assert.deepEqual([...protectedSurfaceSequences(session, path)], [1]);
    assert.deepEqual([...protectedSurfaceSequences({ ...session, id: 'b' }, path)], [0]);
    const records = events.map(event => ({ type: 'event', event }));
    assert.equal(findProtectablePrompt(records, 'req-existing'), events[1]);
    // A summarized prompt can still be pinned: the Harness sends it in front of its summary.
    assert.equal(findProtectablePrompt([...records, { type: 'event', event: { seq: 2, surfaceOp: { op: 'replace' }, sourceEventSeqs: [1] } }], 'req-existing'), events[1]);
  } finally { rmSync(dataDir, { recursive: true, force: true }); }
});

test('real Harness keeps an entire large prompt through manual compaction and restart', {
  skip: !protectionAvailable(process.env.STRATA_HARNESS_DIR) && 'Set STRATA_HARNESS_DIR to the patched bundle',
  timeout: 180_000,
}, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'strata-pins-integration-'));
  let overflow = false;
  const worker = await startScriptedWorker({ chunkDelayMs: 0, simulateOverflow: body => {
    if (!overflow && body.tools?.length && body.messages.some(message => message.role === 'user' && JSON.stringify(message.content).includes('force-overflow'))) {
      overflow = true;
      return 262144;
    }
    return 0;
  } });
  let bridge;
  const newBridge = () => createAgentBridge({ dataDir, env: process.env, connections: () => [], localInstances: () => [
    { id: 'protected-fixture', label: 'Scripted', baseUrl: worker.url, modelId: 'scripted-model', context: 262144 },
  ] });
  t.after(async () => {
    await bridge?.close();
    await worker.close();
    try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* Harness sandbox ACLs may still be closing. */ }
  });
  bridge = newBridge();
  const chatId = 'persistent-protection-test';
  const run = async (message, options = {}) => {
    const frames = [];
    await bridge[options.compact ? 'compactCommand' : 'runTurn']({
      chatId, message, protectContext: options.protect === true, workspacePath: dataDir, onFrame: frame => frames.push(frame),
    });
    assert.equal(frames.filter(frame => frame.type === 'error').length, 0, JSON.stringify(frames.filter(frame => frame.type === 'error')));
    return frames;
  };
  const document = 'SCRIPT:echo protected\n' + Array.from({ length: 1100 }, (_, i) => `${i} ${randomBytes(100).toString('hex')}`).join('\n');
  const hash = text => createHash('sha256').update(text).digest('hex');
  const earlierText = 'SCRIPT:echo earlier\n' + 'Earlier removable text. '.repeat(500);
  const earlier = await run(earlierText);
  const earlierId = earlier.find(frame => frame.type === 'start').requestId;
  await bridge.changeContextProtection(chatId, earlierId, true);
  await bridge.changeContextProtection(chatId, `${earlierId}:assistant`, true);
  assert.deepEqual(bridge.contextProtection(chatId, [`${earlierId}:assistant`]).protectedIds, [`${earlierId}:assistant`]);
  await bridge.changeContextProtection(chatId, `${earlierId}:assistant`, false);
  assert.deepEqual(bridge.contextProtection(chatId, [earlierId]).protectedIds, [earlierId]);
  await bridge.changeContextProtection(chatId, earlierId, false);
  const admitted = await run(document, { protect: true });
  const id = admitted.find(frame => frame.type === 'start').requestId;
  assert.deepEqual(bridge.contextProtection(chatId, [id]).protectedIds, [id]);
  for (let pass = 0; pass < 2; pass++) {
    await run('SCRIPT:echo removable\n' + `Removable text ${pass}. `.repeat(600));
    const before = worker.requests.filter(request => request.summary).length;
    await run('/compact', { compact: true });
    assert.ok(worker.requests.filter(request => request.summary).length > before);
  }
  await run('SCRIPT:echo history before overflow\n' + 'More removable text. '.repeat(600));
  await run('SCRIPT:echo force-overflow');
  const refusal = worker.requests.findIndex(request => request.refused);
  assert.ok(refusal >= 0, 'the provider refused a request');
  assert.ok(worker.requests.slice(refusal + 1).some(request => request.summary), 'the Harness recovered by compacting');
  await bridge.close();
  bridge = newBridge();
  assert.deepEqual(bridge.contextProtection(chatId, [id]).protectedIds, [id]);
  await run('SCRIPT:echo after restart');
  const userTexts = () => JSON.parse(worker.requests.at(-1).raw).messages.filter(message => message.role === 'user')
    .map(({ content }) => typeof content === 'string' ? content : content.map(block => block.text).join(''));
  const matching = userTexts().filter(text => text.includes('SCRIPT:echo protected'));
  assert.deepEqual(matching.map(hash), [hash(document)]);
  assert.ok(!userTexts().includes(earlierText), 'the earlier prompt has already been compacted');
  await bridge.changeContextProtection(chatId, earlierId, true);
  await run('SCRIPT:echo after restoration');
  assert.equal(userTexts().filter(text => text === earlierText).length, 1, 'restores the original once');
  await bridge.changeContextProtection(chatId, id, false);
  assert.deepEqual(bridge.contextProtection(chatId, [id]).protectedIds, []);
});

test('repeated Harness pressure compaction leaves the protected prompt intact', {
  skip: !protectionAvailable(process.env.STRATA_HARNESS_DIR) && 'Set STRATA_HARNESS_DIR to the patched bundle',
  timeout: 180_000,
}, async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'strata-pins-pressure-'));
  const worker = await startScriptedWorker({ chunkDelayMs: 0 });
  const bridge = createAgentBridge({ dataDir, env: process.env, connections: () => [], localInstances: () => [
    { id: 'pressure-fixture', label: 'Scripted', baseUrl: worker.url, modelId: 'scripted-model', context: 16384 },
  ] });
  t.after(async () => {
    await bridge.close();
    await worker.close();
    try { rmSync(dataDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* best effort after Harness shutdown */ }
  });
  const document = 'SCRIPT:hello\nProtected seed\n' + randomBytes(1280).toString('hex');
  for (let round = 0; round < 8; round++) {
    const frames = [];
    await bridge.runTurn({
      chatId: 'protected-pressure', workspacePath: dataDir, mode: 'bypass', protectContext: round === 0,
      message: round === 0 ? document : `SCRIPT:echo round${round}\n${'Removable history. '.repeat(450)}`,
      onFrame: frame => frames.push(frame),
    });
    assert.equal(frames.at(-1)?.type, 'done', JSON.stringify(frames.filter(frame => frame.type === 'error')));
  }
  assert.ok(worker.requests.filter(request => request.summary).length >= 2, 'pressure caused repeated summarization');
  for (const request of worker.requests.filter(request => !request.summary && request.toolNames.length)) {
    const userMessages = JSON.parse(request.raw).messages.filter(message => message.role === 'user');
    const texts = userMessages.map(({ content }) => typeof content === 'string' ? content : content.map(block => block.text).join(''));
    assert.deepEqual(texts.filter(text => text.includes('Protected seed')), [document]);
  }
  const countBefore = worker.requests.length;
  const refused = [];
  await bridge.runTurn({ chatId: 'protected-pressure', workspacePath: dataDir, mode: 'bypass', protectContext: true,
    message: 'An oversized protected prompt. '.repeat(5000), onFrame: frame => refused.push(frame) });
  assert.ok(refused.some(frame => frame.type === 'error' && frame.code === 'CONTEXT_MESSAGE_TOO_LARGE'));
  assert.equal(worker.requests.length, countBefore, 'an oversized protected prompt is rejected before inference');
});
