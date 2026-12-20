import { useEffect, useRef, useState } from 'react';
import { tr } from '../lib/i18n';
import { duration, tokens } from '../lib/format';
import type { LiveCompaction } from '../lib/compaction-live';
import { Markdown } from './Markdown';

const PHASE = {
    reading: 'Reading the older messages…',
    reasoning: 'Thinking about the summary…',
    writing: 'Writing the summary…',
    done: 'Summary written',
    failed: 'This attempt did not finish',
} as const;

/** The summary of a chat's older messages, as the model writes it. */
export function CompactionPanel({ view, onOpenLink }: { view: LiveCompaction; onOpenLink: (url: string) => void }) {
    const live = view.phase !== 'done' && view.phase !== 'failed';
    const scroller = useRef<HTMLDivElement>(null);
    const follow = useRef(true);
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        setNow(Date.now());
        if (!live) return;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, [live, view.startedAt]);
    useEffect(() => { follow.current = true; }, [view.startedAt]);
    useEffect(() => {
        const el = scroller.current;
        if (el && live && follow.current) el.scrollTop = el.scrollHeight;
    }, [live, view.reasoning, view.text]);
    return <aside className="ts-panel compaction-panel" id="compaction-content" aria-label={tr('Compaction')}>
        <div className="plan__head">
            <b>{tr('Compaction')}</b>
            <span role="status">{tr(PHASE[view.phase])}</span>
            <span>{duration(Math.max(0, now - view.startedAt))}</span>
        </div>
        <p className="plan__goal">
            {view.sourceTokens ? tr('About {0} tokens to condense.', [tokens(view.sourceTokens)]) : null}
            {view.request > 1 ? ` ${tr('Request {0}: the chat is summarized in pieces.', [view.request])}` : ''}
        </p>
        <div className="compaction-panel__scroll" ref={scroller} onScroll={e => {
            const el = e.currentTarget;
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 48;
        }}>
            {view.reasoning ? <section className="compaction-panel__reasoning"><h3>{tr('Reasoning')}</h3><p>{view.reasoning}</p></section> : null}
            {view.text ? <section>{view.reasoning ? <h3>{tr('Summary')}</h3> : null}<Markdown text={view.text} onOpenLink={onOpenLink}/></section>
                : !view.reasoning ? <p className="ts-empty">{tr(live ? 'The model reads the older messages first. Its text appears here as it is written.' : 'The model wrote no text.')}</p> : null}
        </div>
    </aside>;
}
