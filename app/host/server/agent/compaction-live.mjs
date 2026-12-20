/** Shows a summary while it is being written. The Harness plugin reports here, the host passes it to the chat's sidebar. Display only: a lost report never
 *  affects the summary itself. */
const KEEP_CHARS = 60_000;
const EVERY_MS = 250;

const quiet = { request() {}, chunk() {}, end() {} };

export function liveSummary({ url, token, sessionId, sourceTokens = null, fetchImpl = fetch, everyMs = EVERY_MS }) {
  if (!url || !token || !sessionId) return quiet;
  const view = { sessionId: String(sessionId), startedAt: Date.now(), phase: 'reading', request: 0, sourceTokens, reasoning: '', text: '' };
  let timer = null, sending = false, again = false, finish = null;
  async function send() {
    if (timer) { clearTimeout(timer); timer = null; }
    if (sending) { again = true; return; }
    sending = true;
    do {
      again = false;
      try {
        const response = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(view), signal: AbortSignal.timeout(2000) });
        await response.body?.cancel();
      } catch { /* the app may be closing */ }
    } while (again);
    sending = false;
  }
  const changed = () => { timer ??= setTimeout(() => { timer = null; void send(); }, everyMs); timer.unref?.(); };
  void send();
  return {
    /** The model is asked: once, or once per piece when the conversation does not fit one request. */
    request() { Object.assign(view, { request: view.request + 1, phase: 'reading', reasoning: '', text: '' }); finish = null; changed(); },
    chunk(chunk) {
      if (chunk.type === 'finish') { finish = chunk.reason?.kind; return; }
      const field = chunk.type === 'text-delta' ? 'text' : chunk.type === 'reasoning-delta' ? 'reasoning' : null;
      if (!field || typeof chunk.text !== 'string') return;
      view.phase = field === 'text' ? 'writing' : 'reasoning';
      view[field] = (view[field] + chunk.text).slice(-KEEP_CHARS);
      changed();
    },
    end(completed) { view.phase = completed && finish !== 'error' && finish !== 'aborted' ? 'done' : 'failed'; void send(); },
  };
}

const PHASES = new Set(['reading', 'reasoning', 'writing', 'done', 'failed']);
/** The report as the chat gets it, or null when it is not one. */
export function liveSummaryView(body) {
  if (!PHASES.has(body?.phase) || !Number.isFinite(body.startedAt)) return null;
  const text = value => typeof value === 'string' ? value.slice(-KEEP_CHARS) : '';
  return { startedAt: body.startedAt, phase: body.phase, request: Number(body.request) || 0, sourceTokens: Number.isFinite(body.sourceTokens) ? body.sourceTokens : null, reasoning: text(body.reasoning), text: text(body.text) };
}
