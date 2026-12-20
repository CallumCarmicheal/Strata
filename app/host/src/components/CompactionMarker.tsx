import { tr } from '../lib/i18n';
import { tokens } from '../lib/format';
import type { ChatMessage } from '../lib/types';
import { Markdown } from './Markdown';
import { Icon } from './ui';

export interface Compaction {
    id: string;
    at: number;
    requestId: string | null;
    partial: boolean;
    replaced: boolean;
    tokens: number | null;
    summary: string;
}

/** The message each marker follows ('' is the top of the chat). */
export function placeCompactions(compactions: Compaction[], messages: ChatMessage[], promptIds: Map<string, string>): Map<string, Compaction[]> {
    const placed = new Map<string, Compaction[]>();
    for (const compaction of compactions) {
        let at = compaction.requestId ? messages.findIndex(m => m.role === 'user' && promptIds.get(m.id) === compaction.requestId) : -1;
        // A woken reply has no prompt of its own in the chat.
        if (at < 0 && compaction.requestId) at = messages.findIndex(m => m.requestId === compaction.requestId);
        // A summary that ends inside a reply is drawn above that reply, the rest covers it whole.
        if (at >= 0 && !compaction.partial && messages[at].role === 'user' && messages[at + 1]?.role === 'assistant') at++;
        const key = messages[at]?.id ?? '';
        placed.set(key, [...(placed.get(key) ?? []), compaction]);
    }
    return placed;
}

export function CompactionMarker({ compaction, onOpenLink }: { compaction: Compaction; onOpenLink: (url: string) => void }) {
    return <details className="compaction-marker" data-replaced={compaction.replaced || undefined}>
        <summary>
            <span className="compaction-marker__label">
                <Icon name="layers" size={13}/>
                <span>{tr(compaction.replaced ? 'Earlier summary' : 'Messages above were summarized')}</span>
                {compaction.tokens ? <span className="muted">{tr('{0} tokens condensed', [tokens(compaction.tokens)])}</span> : null}
                <Icon name="chevron" size={12} className="compaction-marker__chev"/>
            </span>
        </summary>
        <div className="compaction-marker__body">
            <p className="xs muted">{tr(compaction.replaced ? 'A later summary has replaced this one.' : 'The model now sees this summary in place of the messages above. Protected messages stay in full.')}{compaction.partial ? ` ${tr('It also covers the first steps of the reply below.')}` : ''}</p>
            <Markdown text={compaction.summary} onOpenLink={onOpenLink}/>
        </div>
    </details>;
}
