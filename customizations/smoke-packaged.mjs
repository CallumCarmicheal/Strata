import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomInt } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { startScriptedWorker } from '../app/host/tests/helpers/scripted-worker.mjs';
import { parseContextProtection } from '../app/host/src/lib/context-protection.ts';
import { findBrowser } from '../app/host/server/agent/browser-probe.mjs';

if (process.platform !== 'win32' || !process.argv[2]) throw new Error('Pass a scratch Windows installation with both features deployed.');
const install = resolve(process.argv[2]);
assert.ok(install.toLowerCase().startsWith(resolve(tmpdir()).toLowerCase() + '\\'), 'Use a scratch copy under TEMP.');
const scratch = mkdtempSync(join(tmpdir(), 'strata-packaged-features-'));
const pathInScratch = name => join(scratch, name);
for (const dir of ['shell', 'home', 'local', 'roaming', 'workspace']) mkdirSync(pathInScratch(dir));
// Keep the app listener outside Windows' default outgoing ephemeral port range.
let port;
for (let attempt = 0; attempt < 20 && !port; attempt++) {
  const candidate = randomInt(24_000, 45_000);
  const probe = createServer();
  probe.listen(candidate, '127.0.0.1');
  try {
    await once(probe, 'listening');
    await new Promise(resolve => probe.close(resolve));
    port = candidate;
  } catch { /* port reserved or busy */ }
}
assert.ok(port, 'No free smoke-test port.');
writeFileSync(pathInScratch('shell/shell-prefs.json'), JSON.stringify({ port, tray: false }));

const hostOnly = process.argv.includes('--host-only');
const executable = hostOnly ? join(install, 'node', 'node.exe') : join(install, 'strata-desktop.exe');
const worker = await startScriptedWorker({ chunkDelayMs: 0 });
const desktop = spawn(executable, hostOnly ? [join(install, 'host', 'server', 'index.mjs')] : [], {
  cwd: install, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, STRATA_HOME: pathInScratch('home'), STRATA_DESKTOP_DATA_DIR: pathInScratch('shell'),
    STRATA_HARNESS_DIR: join(install, 'harness'), STRATA_COMPONENTS_DIR: pathInScratch('components'), STRATA_WORKSPACE: pathInScratch('workspace'),
    STRATA_PROFILE_DIR: pathInScratch('profiles'), STRATA_RUNTIME_DIR: pathInScratch('runtime'), STRATA_MODELS_DIR: pathInScratch('models'),
    STRATA_SETTINGS_FILE: pathInScratch('app-settings.json'), STRATA_NO_ACQUIRE: '1', STRATA_AGENT_MEMORY: '0',
    APPDATA: pathInScratch('roaming'), LOCALAPPDATA: pathInScratch('local'), WEBVIEW2_USER_DATA_FOLDER: pathInScratch('webview'),
    ...(hostOnly ? { STRATA_PACKAGED: '1', STRATA_REAL_ENGINE: '1', STRATA_PORT: String(port), STRATA_BIND: '127.0.0.1', STRATA_CONTROL_DIR: join(install, 'control') } : {}),
  },
});
const url = `http://127.0.0.1:${port}`;
let log = '';
desktop.stdout.on('data', chunk => { log += chunk; });
desktop.stderr.on('data', chunk => { log += chunk; });

const send = (path, body) => fetch(url + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
const post = async (path, body) => {
  const response = await send(path, body);
  assert.equal(response.status, 200, `${path}: ${response.status}`);
  return response.json();
};
const sessionId = 'packaged-customization-smoke';
let renderer;
try {
  let ready = false;
  for (let i = 0; i < 120 && desktop.exitCode === null; i++) {
    try { if ((await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000) })).ok) { ready = true; break; } } catch { /* wait for Tauri's host */ }
    await delay(250);
  }
  assert.ok(ready, `The packaged app did not start. Scratch data: ${scratch}\n${log}`);
  assert.match(await (await fetch(url)).text(), /<script[^>]+src="[^\"]*assets\//);
  const provider = await post('/api/model-providers', { kind: 'custom', name: 'Local smoke fixture', baseUrl: worker.url,
    protocol: 'openai-chat', apiKey: '', models: [{ id: 'scripted-model', name: 'Scripted', contextMax: 262144 }] });
  const remoteModel = { connectionId: provider.connections[0].id, modelId: 'scripted-model' };
  let turn = 0;
  const chat = async (message, protectContext = false) => {
    const requestId = `req_packaged-${++turn}`;
    const response = await send('/api/chat/stream', { sessionId, requestId, message, remoteModel, protectContext, mode: 'bypass' });
    assert.equal(response.status, 200, `Chat request failed: ${response.status}`);
    const frames = (await response.text()).trim().split('\n').filter(Boolean).map(JSON.parse);
    assert.equal(frames.some(frame => frame.type === 'error'), false, JSON.stringify(frames.filter(frame => frame.type === 'error')));
    assert.equal(frames.find(frame => frame.type === 'start' && frame.agent)?.requestId, requestId, JSON.stringify(frames));
    return frames;
  };
  const input = 'SCRIPT:echo protected\n  Packaged check.  \n';
  const parsed = parseContextProtection('/nocompact\n' + input, false);
  const frames = await chat(parsed.text, parsed.protectContext);
  const requestId = frames.find(frame => frame.type === 'start' && frame.agent)?.requestId;
  assert.ok(requestId);
  assert.deepEqual((await post('/api/chat/context-protection', { sessionId, requestIds: [requestId] })).protectedIds, [requestId]);
  const toolNames = worker.requests.findLast(request => request.toolNames.length)?.toolNames ?? [];
  const open = toolNames.find(name => name.includes('visual') && name.endsWith('__browser_open'));
  const click = toolNames.find(name => name.includes('visual') && name.endsWith('__browser_click'));
  assert.ok(open && click, JSON.stringify(toolNames));
  await chat(`SCRIPT:call ${open} ${JSON.stringify({ html: '<title>Packaged window</title><button onclick="this.textContent=\'Clicked\'">Press</button>', title: 'Packaged window' })}`);
  await post('/api/setup/step', { step: 1, flowVersion: 2, dismissed: true });
  const at = new Date().toISOString();
  const saved = await fetch(`${url}/api/chats/${sessionId}`, { method: 'PUT', headers: { 'content-type': 'application/json', 'x-strata-client': 'packaged-smoke' }, body: JSON.stringify({
    id: sessionId, title: 'Packaged smoke', createdAt: at, updatedAt: at, messages: [
      { id: 'fixture-user', at, role: 'user', content: input, requestId },
      { id: 'fixture-reply', at, role: 'assistant', content: 'Protected prompt admitted.', requestId },
    ],
  }) });
  assert.equal(saved.status, 200);
  const require = createRequire(new URL('../app/host/package.json', import.meta.url));
  const { chromium } = require('playwright-core');
  renderer = await chromium.launch({ executablePath: findBrowser().path, headless: true });
  const page = await renderer.newPage({ viewport: { width: 1360, height: 920 } });
  await page.goto(`${url}/#/chat/${sessionId}`);
  await page.getByRole('button', { name: 'Unpin protected message' }).first().waitFor({ timeout: 15_000 });
  await page.getByRole('button', { name: 'Open browser in separate window' }).click();
  await page.getByRole('button', { name: 'Hide separate browser window' }).waitFor();
  await page.locator('#browser-content .vb-frame').waitFor();
  const browserState = () => fetch(`${url}/api/visual-browser/state?sessionId=${sessionId}`).then(response => response.json()).then(value => value.state);
  const detached = await browserState();
  assert.equal(detached.mode, 'external');
  await chat(`SCRIPT:call ${click} {"ref":"e1"}`);
  await page.locator('#browser-content .vb-cursor').waitFor();
  assert.ok(worker.requests.some(request => /Clicked/.test(request.raw) && JSON.parse(request.raw).messages.some(message => message.role === 'tool' && JSON.stringify(message.content).includes('Clicked'))));
  await page.getByRole('button', { name: 'Hide separate browser window' }).click();
  await page.getByRole('button', { name: 'Open browser in separate window' }).waitFor();
  const embedded = await browserState();
  assert.equal(embedded.mode, 'embedded');
  assert.equal(embedded.url, detached.url);
  assert.match(embedded.frame, /^data:image\/jpeg;base64,/);
  const last = JSON.parse(worker.requests.findLast(request => request.toolNames.length).raw).messages;
  assert.equal(last.filter(message => message.role === 'user' && (typeof message.content === 'string' ? message.content : message.content.map(block => block.text).join('')) === input).length, 1);
  await page.locator('#browser-content').getByRole('button', { name: 'Close browser' }).click();
  await page.locator('#browser-content').waitFor({ state: 'detached' });
  console.log('Packaged Strata verified protected prompt admission and browser interaction across window modes.');
} finally {
  await renderer?.close();
  if (desktop.exitCode === null) {
    const stopped = once(desktop, 'exit');
    spawnSync('taskkill', ['/PID', String(desktop.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 5000 });
    await Promise.race([stopped, delay(6000, undefined, { ref: false })]);
  }
  await worker.close();
}
