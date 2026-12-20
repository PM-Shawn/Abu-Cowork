import { useCallback, useLayoutEffect, useRef, useState, type ComponentProps } from 'react';
import { format, useI18n } from '@/i18n';
import { Button } from '@/components/ds/button';
import { RowMenus, type RowMenuControls } from '@/components/sidebar/RowMenus';
import { conversationRowElement } from '@/components/sidebar/conversationRowFocus';
import { focusIsOnWindow } from '@/components/toolbox/cardFocus';
import { useCloudWaitingConversations } from '@/hooks/useConversationMove';
import { useChatStore } from '@/stores/chatStore';
import ConversationRow from './ConversationRow';

const VISIBLE_ROWS = 4;

export default function CloudNeedsActionSection({
  activeConversationId, onSelect, menu, editingId, onFinishEdit, revealId,
}: {
  activeConversationId: string | null;
  onSelect: (id: string) => void;
  menu?: Pick<ComponentProps<typeof RowMenus>, 'items' | 'onOpenChange' | 'onCloseAutoFocus'>;
  editingId?: string | null;
  revealId?: string | null;
  onFinishEdit?: (id: null) => void;
}) {
  const { t } = useI18n();
  const waiting = useCloudWaitingConversations();
  const index = useChatStore(s => s.conversationIndex);
  const [expanded, setExpanded] = useState(false);
  const restoreFocus = useRef(false);
  const trackToggle = useCallback((button: HTMLButtonElement | null) => {
    if (button) return () => { restoreFocus.current = document.activeElement === button; };
  }, []);
  useLayoutEffect(() => {
    if (!restoreFocus.current) return;
    restoreFocus.current = false;
    if (waiting.length && focusIsOnWindow()) conversationRowElement(waiting[waiting.length - 1])?.focus();
  }, [waiting]);
  if (!expanded && revealId && waiting.indexOf(revealId) >= VISIBLE_ROWS) setExpanded(true);
  if (expanded && waiting.length <= VISIBLE_ROWS) setExpanded(false);
  if (!waiting.length) return null;
  const rows = (menus?: RowMenuControls) => (expanded ? waiting : waiting.slice(0, VISIBLE_ROWS)).map(id => (
    <ConversationRow key={id} id={id} conv={index[id]} waiting selected={id === activeConversationId}
      onSelect={onSelect} menus={menus} editing={id === editingId} onFinishEdit={onFinishEdit} />
  ));
  return (
    <section aria-label={t.cloud.needsActionSection} className="px-4 pt-2 pb-1" data-testid="cloud-needs-action-section">
      <div className="flex h-7 items-center px-2 text-ui-sm font-medium text-label-tertiary">
        {format(t.cloud.needsActionCount, { count: waiting.length })}
      </div>
      {menu ? <RowMenus {...menu} moreLabel={t.sidebar.moreActions} className="space-y-1">{rows}</RowMenus> : rows()}
      {waiting.length > VISIBLE_ROWS && (
        <Button ref={trackToggle} variant="plain" size="sm" onClick={() => setExpanded(!expanded)}>
          {expanded ? t.cloud.needsActionCollapse : format(t.cloud.needsActionExpandMore, { count: waiting.length - VISIBLE_ROWS })}
        </Button>
      )}
    </section>
  );
}
