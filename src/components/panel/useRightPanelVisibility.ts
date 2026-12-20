import { useVisibleCloudTranscriptId } from '@/hooks/useCloudProgress';
import { useChatStore } from '@/stores/chatStore';
import { useHasTabs, usePreviewStore } from '@/stores/previewStore';
import { useSettingsStore } from '@/stores/settingsStore';

export function useRightPanelVisibility() {
  const collapsed = useSettingsStore(s => s.rightPanelCollapsed);
  const toggleRightPanel = useSettingsStore(s => s.toggleRightPanel);
  const chat = useSettingsStore(s => s.viewMode === 'chat');
  const hasAnyTab = useHasTabs();
  const emptyPanelShown = usePreviewStore(s => s.currentConversationId !== null && s.emptyPanelShown[s.currentConversationId] === true);
  const remoteId = useVisibleCloudTranscriptId();
  const localMessages = useChatStore(s => !!(s.activeConversationId && s.conversations[s.activeConversationId]?.messages?.length));
  const hasMessages = localMessages || !!remoteId;
  const hasWorkspace = useChatStore(s => !!(s.activeConversationId && s.conversations[s.activeConversationId]?.workspacePath));
  const rightPanelBeside = chat && !collapsed && (hasMessages || hasAnyTab || (hasWorkspace && emptyPanelShown));
  const showRightPanelToggle = chat && !rightPanelBeside && (hasMessages || hasAnyTab || hasWorkspace);
  const openRightPanel = () => {
    if (hasMessages || hasAnyTab) toggleRightPanel();
    else usePreviewStore.getState().showEmptyPanel();
  };
  return { rightPanelBeside, showRightPanelToggle, openRightPanel, hasMessages, hasWorkspace, collapsed, remoteId };
}
