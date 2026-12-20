import { useSyncExternalStore } from 'react';

export interface LiveCompaction {
  chatId: string;
  startedAt: number;
  phase: 'reading' | 'reasoning' | 'writing' | 'done' | 'failed';
  request: number;
  sourceTokens: number | null;
  reasoning: string;
  text: string;
}

const views = new Map<string, LiveCompaction>();
const listeners = new Set<() => void>();

export const compactionTabId = (sessionId: string) => `compaction:${sessionId}`;

export function applyLiveCompaction(raw: unknown): void {
  const view = raw as LiveCompaction;
  if (typeof view?.chatId !== 'string' || (views.get(view.chatId)?.startedAt ?? 0) > view.startedAt) return;
  views.set(view.chatId, view);
  for (const fn of listeners) fn();
}

export function closeLiveCompaction(sessionId: string): void {
  if (views.delete(sessionId)) for (const fn of listeners) fn();
}

export function useLiveCompaction(sessionId: string | undefined): LiveCompaction | null {
  return useSyncExternalStore(
    fn => { listeners.add(fn); return () => listeners.delete(fn); },
    () => (sessionId ? views.get(sessionId) ?? null : null),
    () => null,
  );
}
