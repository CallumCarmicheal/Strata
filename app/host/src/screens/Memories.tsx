import { tr } from '../lib/i18n';
/** Memories: what the assistant remembers between chats, by folder. `?folder=` opens one folder, `&chat=` is the chat that asked. */
import { Screen } from '../components/layout';
import { MemoriesPanel } from '../components/MemoriesPanel';
import { useLocation } from '../lib/router';

export function MemoriesScreen() {
  const { query } = useLocation();
  return <Screen title={tr('Memories')}>
    <MemoriesPanel folder={query.get('folder')} chatId={query.get('chat')} />
  </Screen>;
}
