import { tr } from '../lib/i18n';
/**
 * The Memories page: what the assistant remembers between chats, place by place.
 *
 * A memory applies everywhere (global) or to one folder and the folders inside it. The assistant saves them with its memory tools; here a
 * person can read, add, change, move and remove them. The host owns the truth (/api/memory/areas, /api/memory/area, /api/memory).
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { api } from '../lib/client';
import { useStore } from '../lib/store';
import { Btn, Dialog, ErrorNotice, Field, Icon, Select } from './ui';

const KINDS = ['convention', 'preference', 'architecture', 'decision', 'bugfix', 'fact'] as const;
type Kind = typeof KINDS[number];
const KIND_NAMES: Record<Kind, string> = {
  convention: 'Convention', preference: 'Preference', architecture: 'Architecture', decision: 'Decision', bugfix: 'Bug fix lesson', fact: 'Fact',
};
const SOURCE_NAMES: Record<string, string> = { user: 'Added by you', tool: 'Saved by the assistant', auto: 'Noticed automatically' };

interface Area { scope: 'global' | 'workspace'; key: string; workspacePath: string | null; count: number; updatedAt: string }
interface Memory {
  id: string; scope: 'global' | 'workspace'; workspacePath: string | null; kind: Kind; title: string; content: string;
  citedFiles: string[]; stale: boolean; staleFiles?: string[]; source: string; useCount: number; createdAt: string; updatedAt: string;
}
interface Draft { id?: string; title: string; content: string; kind: Kind; place: string }
/** A place in the picker: '' is everywhere, otherwise a folder's key. */
interface Place { key: string; path: string | null; name: string; count: number }

const GLOBAL = '';
/** The host's key for a folder (cognitive-memory.mjs normalizeWorkspaceKey): forward slashes, no trailing slash, lower case on Windows. */
const folderKey = (path: string) => {
  const key = path.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(key) || path.includes('\\') ? key.toLowerCase() : key;
};
const shortDate = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? '' : d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' }); };

/** `folder` opens the page on that folder (from a chat's menu or a workspace); `chatId` lets a chat's own folder take new memories. */
export function MemoriesPanel({ folder = null, chatId = null }: { folder?: string | null; chatId?: string | null }) {
  const workspaces = useStore(s => s.workspaces);
  const [areas, setAreas] = useState<Area[] | null>(null);
  const [place, setPlace] = useState<string>(folder ? folderKey(folder) : GLOBAL);
  useEffect(() => { if (folder) setPlace(folderKey(folder)); }, [folder]);
  const [memories, setMemories] = useState<Memory[] | null>(null);
  const [filter, setFilter] = useState('');
  const [error, setError] = useState('');
  const [draft, setDraft] = useState<Draft | null>(null);
  const [formError, setFormError] = useState('');
  const [remove, setRemove] = useState<Memory | null>(null);
  const [busy, setBusy] = useState(false);

  const places = useMemo<Place[]>(() => {
    const list: Place[] = [{ key: GLOBAL, path: null, name: 'Everywhere', count: areas?.find(a => a.scope === 'global')?.count ?? 0 }];
    const seen = new Set<string>();
    for (const area of areas ?? []) {
      if (area.scope !== 'workspace' || seen.has(area.key)) continue;
      seen.add(area.key);
      const ws = workspaces.find(w => folderKey(w.path) === area.key);
      list.push({ key: area.key, path: area.workspacePath ?? ws?.path ?? area.key, name: ws?.name ?? area.workspacePath ?? area.key, count: area.count });
    }
    for (const ws of workspaces) {
      const key = folderKey(ws.path);
      if (!seen.has(key)) { seen.add(key); list.push({ key, path: ws.path, name: ws.name, count: 0 }); }
    }
    if (folder && !seen.has(folderKey(folder))) list.push({ key: folderKey(folder), path: folder, name: folder, count: 0 });
    return list;
  }, [areas, workspaces, folder]);
  const current = places.find(p => p.key === place) ?? places[0];

  const loadAreas = useCallback(async () => {
    try { setAreas((await api.get<{ areas: Area[] }>('/api/memory/areas')).areas); setError(''); }
    catch (e) { setError(e instanceof Error ? e.message : 'Memories could not be read.'); }
  }, []);
  const loadPlace = useCallback(async (key: string) => {
    try { setMemories((await api.get<{ memories: Memory[] }>(`/api/memory/area?key=${encodeURIComponent(key)}`)).memories); setError(''); }
    catch (e) { setError(e instanceof Error ? e.message : 'Memories could not be read.'); }
  }, []);
  useEffect(() => { void loadAreas(); }, [loadAreas]);
  useEffect(() => { setMemories(null); void loadPlace(place); }, [place, loadPlace]);
  const reload = async () => { await Promise.all([loadAreas(), loadPlace(place)]); };

  async function submit() {
    if (!draft) return;
    if (!draft.content.trim()) { setFormError('Write what the assistant should remember.'); return; }
    const target = places.find(p => p.key === draft.place);
    const where = draft.place === GLOBAL ? { scope: 'global' } : { scope: 'workspace', workspacePath: target?.path ?? draft.place };
    setBusy(true);
    try {
      const body = { confirmed: true, title: draft.title.trim() || undefined, content: draft.content, kind: draft.kind, ...where, ...(chatId ? { chatId } : {}) };
      if (draft.id) await api.patch(`/api/memory/${encodeURIComponent(draft.id)}`, body);
      else await api.post('/api/memory', body);
      setDraft(null); setFormError('');
      if (draft.place !== place) setPlace(draft.place); else await reload();
      if (draft.place !== place) await loadAreas();
    } catch (e) { setFormError(e instanceof Error ? e.message : 'The memory could not be saved.'); }
    finally { setBusy(false); }
  }

  const needle = filter.trim().toLowerCase();
  const shown = (memories ?? []).filter(m => !needle || `${m.title}\n${m.content}\n${m.kind}`.toLowerCase().includes(needle));
  const placeOptions = places.map(p => ({ value: p.key, label: p.key === GLOBAL ? `${tr('Everywhere')} (${p.count})` : `${p.name} (${p.count})` }));

  return <div className="stack stack--lg settings-memories">
    <p className="small muted">{tr('What the assistant remembers between chats. A memory applies everywhere, or to one folder and the folders inside it. The assistant reads the ones that fit when a chat starts and can search the rest.')}</p>
    {error ? <ErrorNotice message={tr(error)} onRetry={() => void reload()} /> : null}

    <section className="settings-section">
      <div className="settings-memories__bar">
        <Select ariaLabel={tr('Place')} translateLabels={false} value={current?.key ?? GLOBAL} options={placeOptions} onChange={value => setPlace(value)} menuMinWidth={280} />
        <input className="st-input settings-memories__filter" type="search" aria-label={tr('Filter memories')} placeholder={tr('Filter…')} value={filter} onChange={e => setFilter(e.target.value)} />
        <Btn icon="refresh" variant="ghost" title={tr('Refresh')} aria-label={tr('Refresh')} onClick={() => void reload()} />
        <Btn icon="plus" variant="primary" onClick={() => { setFormError(''); setDraft({ title: '', content: '', kind: 'convention', place: current?.key ?? GLOBAL }); }}>{tr('Add a memory')}</Btn>
      </div>
      {current && current.key !== GLOBAL ? <p className="small muted settings-memories__path" title={current.path ?? ''}><Icon name="folder" size={13} /> {current.path}</p> : null}
      {current?.key !== GLOBAL ? <p className="small muted">{tr('Chats in this folder also get the memories under Everywhere.')}</p> : null}

      {memories === null ? <p className="small muted">{tr('Loading memories…')}</p>
        : shown.length ? <div className="st-card st-card--flush">
          {shown.map(m => <Field key={m.id} wide label={<span className="settings-memories__title">{m.title}</span>} hint={<>
            <span className="settings-memories__content">{m.content}</span>
            <span className="settings-memories__meta">
              {tr(KIND_NAMES[m.kind] ?? m.kind)} · {tr(SOURCE_NAMES[m.source] ?? m.source)} · {tr('Changed {0}', [shortDate(m.updatedAt)])}{m.useCount ? <> · {tr('Used {0} times', [String(m.useCount)])}</> : null}
              {m.stale ? <> · <span className="settings-memories__stale" title={(m.staleFiles ?? []).join('\n')}><Icon name="warning" size={12} /> {tr('A file it mentions has changed')}</span></> : null}
            </span>
          </>}>
            <div className="row">
              <Btn size="sm" disabled={busy} onClick={() => { setFormError(''); setDraft({ id: m.id, title: m.title, content: m.content, kind: m.kind, place: m.scope === 'global' ? GLOBAL : folderKey(m.workspacePath ?? current?.path ?? '') }); }}>{tr('Edit')}</Btn>
              <Btn size="sm" disabled={busy} onClick={() => setRemove(m)}>{tr('Remove')}</Btn>
            </div>
          </Field>)}
        </div>
        : <div className="provider-empty"><Icon name="memory" size={26} /><strong>{tr(needle ? 'No memories match' : 'No memories here yet')}</strong><p className="small muted">{tr(needle ? 'Try other words, or clear the filter.' : 'For example: “Use tabs for indentation in this project”, or “Answer in short paragraphs”.')}</p></div>}
    </section>

    <Dialog open={draft !== null} title={tr(draft?.id ? 'Edit memory' : 'Add a memory')} compact onClose={() => setDraft(null)} actions={<><Btn onClick={() => setDraft(null)}>{tr('Cancel')}</Btn><Btn variant="primary" disabled={busy} onClick={() => void submit()}>{tr('Save memory')}</Btn></>}>
      {draft ? <div className="stack">
        <label className="input-field"><span>{tr('Title ')}<span className="muted">{tr('(optional)')}</span></span><input className="st-input" aria-label={tr('Title')} value={draft.title} placeholder={tr('For example: Indentation')} onChange={e => setDraft({ ...draft, title: e.target.value })} /></label>
        <label className="input-field"><span>{tr('What to remember')}</span><textarea className="st-input" rows={6} aria-label={tr('What to remember')} value={draft.content} placeholder={tr('One clear, self-contained note.')} onChange={e => setDraft({ ...draft, content: e.target.value })} /></label>
        <div className="input-field"><span>{tr('Kind')}</span><Select ariaLabel={tr('Kind')} value={draft.kind} options={KINDS.map(k => ({ value: k, label: KIND_NAMES[k] }))} onChange={value => setDraft({ ...draft, kind: value as Kind })} /></div>
        <div className="input-field"><span>{tr('Applies to')}</span><Select ariaLabel={tr('Applies to')} translateLabels={false} value={draft.place} options={places.map(p => ({ value: p.key, label: p.key === GLOBAL ? tr('Everywhere') : p.name }))} onChange={value => setDraft({ ...draft, place: value })} menuMinWidth={280} /></div>
        {formError ? <p className="small inline-error" role="alert">{tr(formError)}</p> : null}
      </div> : null}
    </Dialog>
    <Dialog open={remove !== null} title={tr('Remove this memory?')} compact onClose={() => setRemove(null)} actions={<><Btn onClick={() => setRemove(null)}>{tr('Keep it')}</Btn><Btn variant="danger" onClick={() => { const memory = remove!; setRemove(null); void (async () => { try { const query = new URLSearchParams({ scope: memory.scope, expectedUpdate: memory.updatedAt, ...(memory.workspacePath ? { workspacePath: memory.workspacePath } : {}), ...(chatId ? { chatId } : {}) }); await api.del(`/api/memory/${encodeURIComponent(memory.id)}?${query}`); await reload(); } catch (e) { setError(e instanceof Error ? e.message : 'The memory could not be removed.'); } })(); }}>{tr('Remove')}</Btn></>}>
      <p>{remove ? tr('The assistant will no longer remember “{0}”.', [remove.title]) : null}</p>
    </Dialog>
  </div>;
}
