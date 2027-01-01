import { memo, useState, useEffect } from 'react';
import type { Message, MessageContent } from '@/types';
import MarkdownRenderer from './MarkdownRenderer';
import ToolCallsGroup, { InlineToolResultImages } from './ToolCallsGroup';
import { useChatStore, useActiveConversation } from '@/stores/chatStore';
import { useCloudConversationId } from '@/hooks/useConversationMove';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { sendFeedback } from '@/utils/consoleFeedback';
import { cn } from '@/lib/utils';
import { Button, IconButton } from '@/components/ds/button';
import { Pressable } from '@/components/ds/pressable';
import { copyToField } from '@/core/cloud/messageEdits';
import { runFailureText, type RunFailureReason } from '@/core/cloud/runFailure';
import { Icon } from '@/components/ds/icon';
import { AppIcons } from '@/components/ds/icons';
import { InlineMessage } from '@/components/ds/inline-message';
import { Tag } from '@/components/ds/tag';
import { TextArea } from '@/components/ds/text-area';
import { usePreviewStore } from '@/stores/previewStore';
import { useImageLightboxStore } from '@/stores/imageLightboxStore';
import { useTodosStore } from '@/stores/todosStore';
import { useLabsFlag } from '@/core/labs/resolve';
import { LABS_TODOS_INBOX } from '@/core/labs/registry';
import { runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { ensureConversationModelUsable } from './sendModelGuard';
import { announceChatTurnScrollIntent } from './chatTurnScrollIntent';
import { useI18n } from '@/i18n';
import { getBaseName, loadLocalImage } from '@/utils/pathUtils';
import { formatRelativeTime } from '@/utils/messageTime';
import { rebuildImageAttachments } from './imageAttachmentRebuild';
import RunErrorDetails from './RunErrorDetails';
import { editsImage } from './cloudRedo';
import { useCanRedoConversation, useRedoTurn, useRunsHere } from './redoTurn';
import { reattachRoutingPrefix, retryTurn } from './retryTurn';
import { ConversationBranchButton } from './ConversationBranchButton';
import { isConversationBranchReply } from '@/core/session/conversationBranchHistory';
import abuAvatar from '@/assets/abu-avatar.png';
import AgentAvatar from '@/components/common/AgentAvatar';
import TeamAvatar from '@/components/team/TeamAvatar';
import { isIntroductionMessage } from '@/core/team/expertContact';
import { resumeTeamRunAfterRestart } from '@/core/team/resumeAfterRestart';
import { runRequestText } from '@/utils/steeredTurn';

// Regex to match [Attachment: `path`] patterns in user messages
const ATTACHMENT_PATTERN = /\[Attachment:\s*`([^`]+)`\]/g;

// Threshold for auto-collapsing long user messages
const LONG_TEXT_CHARS = 500;
const LONG_TEXT_LINES = 8;

/** Extract attachment paths and clean text from user message content */
function extractAttachments(text: string): { cleanText: string; attachmentPaths: string[] } {
  const paths: string[] = [];
  const cleanText = text.replace(ATTACHMENT_PATTERN, (_, path) => {
    paths.push(path);
    return '';
  }).trim();
  return { cleanText, attachmentPaths: paths };
}

/** Image thumbnail that loads from base64 data, disk filePath, or snapshot fallback */
type UserImageBlock = Extract<MessageContent, { type: 'image' }>;

function UserImageThumbnail({
  image,
  images,
  index,
  messageId,
}: {
  image: UserImageBlock;
  images: UserImageBlock[];
  index: number;
  messageId: string;
}) {
  const { t } = useI18n();
  const conversationId = useChatStore((s) => s.activeConversationId) ?? undefined;
  const workspacePath = useChatStore((s) => {
    const id = s.activeConversationId;
    return id ? (s.conversations[id]?.workspacePath ?? null) : null;
  });
  const hasData = !!image.source.data;
  const [diskSrc, setDiskSrc] = useState<string | null>(null);
  const [expired, setExpired] = useState(false);

  useEffect(() => {
    if (hasData || !image.filePath) return;
    let cancelled = false;
    let revoke: string | null = null;

    // Try original first; fall back to snapshot via resolveFileSource
    (async () => {
      const { resolveFileSource } = await import('@/core/session/outputSnapshots');
      const resolved = await resolveFileSource(conversationId, image.filePath!, workspacePath);
      if (cancelled) return;
      if (resolved.status !== 'available') {
        setExpired(true);
        return;
      }
      try {
        const url = await loadLocalImage(resolved.path);
        if (cancelled) { URL.revokeObjectURL(url); return; }
        revoke = url;
        setDiskSrc(url);
      } catch {
        if (!cancelled) setExpired(true);
      }
    })();

    return () => { cancelled = true; if (revoke) URL.revokeObjectURL(revoke); };
  }, [hasData, image.filePath, conversationId, workspacePath]);

  const src = hasData
    ? `data:${image.source.media_type};base64,${image.source.data}`
    : diskSrc;

  if (expired) {
    return (
      <div
        className="flex h-8 w-8 items-center justify-center overflow-hidden rounded-control border border-separator bg-fill"
        title={t.chat.imageExpired}
      >
        <Icon icon={AppIcons.imageMissing} className="text-label-tertiary" />
      </div>
    );
  }

  if (!src) {
    return (
      <div className="h-8 w-8 overflow-hidden rounded-control border border-separator bg-fill" />
    );
  }

  return (
    <Pressable
      className="h-8 w-8 overflow-hidden rounded-control border border-separator transition-colors duration-fast hover:border-control-border"
      onClick={(event) => {
        useImageLightboxStore.getState().open(
          images.map((item, imageIndex) => ({
            id: `${messageId}:image:${imageIndex}`,
            data: item.source.data,
            mediaType: item.source.media_type,
            filePath: item.filePath,
            conversationId,
            workspacePath,
          })),
          index,
          event.currentTarget,
        );
      }}
      title={t.chat.clickToViewFull}
      aria-label={t.chat.clickToViewFull}
    >
      <img src={src} alt="" className="w-full h-full object-cover" />
    </Pressable>
  );
}

/** Clickable file chip for user message attachments. Memoized: its reveal button carries
 *  a tooltip, and the bubble above it re-renders with every streamed token of the reply. */
const UserAttachmentChip = memo(function UserAttachmentChip({ filePath }: { filePath: string }) {
  const { t } = useI18n();
  const openPreview = usePreviewStore((s) => s.openPreview);
  const fileName = getBaseName(filePath);

  const handleClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    openPreview(filePath);
  };

  const handleReveal = async (e: React.MouseEvent) => {
    e.stopPropagation();
    e.preventDefault();
    try {
      const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
      await revealItemInDir(filePath);
    } catch { /* ignore in non-Tauri env */ }
  };

  return (
    <span className="group/chip inline-flex items-center gap-1 rounded-control border border-separator bg-surface py-1 pl-2 pr-1 transition-colors duration-fast hover:border-control-border">
      <Pressable
        className="inline-flex min-w-0 items-center gap-1 rounded-control text-ui text-label"
        title={filePath}
        onClick={handleClick}
      >
        <Icon icon={AppIcons.file} size="sm" className="text-label-secondary" />
        <span className="max-w-52 truncate">{fileName}</span>
      </Pressable>
      <IconButton
        icon={AppIcons.folderOpen}
        label={t.chat.openInFinder}
        size="sm"
        onClick={handleReveal}
        className="opacity-0 group-hover/chip:opacity-100 focus-visible:opacity-100"
      />
    </span>
  );
});

// Helper to get text content from Message
function getTextContent(content: string | MessageContent[]): string {
  if (typeof content === 'string') return content;
  const textBlock = content.find((c) => c.type === 'text');
  return textBlock?.type === 'text' ? textBlock.text : '';
}

// Helper to get image blocks from Message content
function getImageBlocks(content: string | MessageContent[]): Extract<MessageContent, { type: 'image' }>[] {
  if (typeof content === 'string') return [];
  return content.filter((c): c is Extract<MessageContent, { type: 'image' }> => c.type === 'image');
}

// Thinking block component for extended thinking
function ThinkingBlock({ thinking }: { thinking: string }) {
  const [expanded, setExpanded] = useState(false);
  const { t } = useI18n();

  return (
    <div className="my-3 max-w-full overflow-hidden rounded-panel border border-separator bg-surface">
      <Pressable
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
        className="flex w-full items-center gap-2 px-3 py-2 text-ui transition-colors duration-fast hover:bg-fill-hover"
      >
        <Icon icon={expanded ? AppIcons.expand : AppIcons.disclose} size="sm" className="text-label-tertiary" />
        <Icon icon={AppIcons.thinking} size="sm" className="text-label-secondary" />
        <span className="font-medium text-label">{t.chat.thinkingProcess}</span>
      </Pressable>
      {expanded && (
        <div className="border-t border-separator px-4 py-3">
          <pre className="whitespace-pre-wrap break-words text-ui-sm text-label-secondary">
            {thinking}
          </pre>
        </div>
      )}
    </div>
  );
}

// Message action toolbar
interface MessageActionsProps {
  readOnly?: boolean;
  /** Whether the turn can be redone now: edited, or its reply regenerated. */
  canRedo: boolean;
  message: Message;
  /** Absent: the message offers no edit (a message steered into a run). */
  onEdit?: () => void;
  onRegenerate: () => void;
  isUser: boolean;
  conversationId?: string;
}

/**
 * Hover-only timestamp shown next to / below a message bubble.
 * Inline so callers can position it per role (user → below bubble right-aligned,
 * assistant → alongside actions). Lives inside a `group` parent that toggles
 * opacity on hover.
 */
function MessageTimestamp({ timestamp, className = '' }: { timestamp: number; className?: string }) {
  return (
    <span
      className={cn('select-none whitespace-nowrap text-caption text-label-tertiary tabular-nums opacity-0 transition-opacity duration-fast group-hover:opacity-100', className)}
      title={new Date(timestamp).toLocaleString()}
    >
      {formatRelativeTime(timestamp)}
    </span>
  );
}

function MessageActions({ message, onEdit, onRegenerate, isUser, conversationId, readOnly, canRedo }: MessageActionsProps) {
  const { t } = useI18n();
  const showTodosInbox = useLabsFlag(LABS_TODOS_INBOX);
  const [copied, setCopied] = useState(false);
  const [addedToTodos, setAddedToTodos] = useState(false);
  const [feedbackRating, setFeedbackRating] = useState<'positive' | 'negative' | null>(null);
  const activeSkill = useChatStore((s) => {
    const conv = conversationId ? s.conversations[conversationId] : undefined;
    return conv?.activeSkills?.[0] ?? null;
  });
  const branchMessageId = useChatStore(state => {
    if (isConversationBranchReply(message)) return message.id;
    const messages = conversationId ? state.conversations[conversationId]?.messages : undefined;
    const index = messages?.findIndex(candidate => candidate.id === message.id) ?? -1;
    if (!messages || index < 0) return undefined;
    for (let cursor = index - 1; cursor >= 0; cursor--) {
      const candidate = messages[cursor];
      if (candidate.role === 'user' && !candidate.isSystem) break;
      if (isConversationBranchReply(candidate)) return candidate.id;
    }
    return undefined;
  });

  const handleCopy = async () => {
    const text = getTextContent(message.content);
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="flex items-center gap-1 opacity-0 transition-opacity duration-fast group-hover:opacity-100 focus-within:opacity-100 has-[[role=status]]:opacity-100">
      <IconButton
        icon={copied ? AppIcons.done : AppIcons.copy}
        label={t.chat.copy}
        size="sm"
        onClick={handleCopy}
      />

      {/* Edit button - only for user messages */}
      {canRedo && isUser && onEdit && (
        <IconButton icon={AppIcons.rename} label={t.chat.edit} size="sm" onClick={onEdit} />
      )}

      {/* Regenerate button - only for assistant messages */}
      {canRedo && !isUser && (
        <IconButton icon={AppIcons.retry} label={t.chat.regenerate} size="sm" onClick={onRegenerate} />
      )}

      {/* Feedback buttons - only for assistant messages */}
      {!readOnly && !isUser && (
        <>
          <IconButton
            icon={AppIcons.thumbsUp}
            label={t.chat.feedbackPositive}
            size="sm"
            aria-pressed={feedbackRating === 'positive'}
            onClick={() => {
              const next = feedbackRating === 'positive' ? null : 'positive';
              setFeedbackRating(next);
              sendFeedback(next ?? 'cancel', conversationId, message.id, activeSkill);
            }}
          />
          <IconButton
            icon={AppIcons.thumbsDown}
            label={t.chat.feedbackNegative}
            size="sm"
            aria-pressed={feedbackRating === 'negative'}
            onClick={() => {
              const next = feedbackRating === 'negative' ? null : 'negative';
              setFeedbackRating(next);
              sendFeedback(next ?? 'cancel', conversationId, message.id, activeSkill);
            }}
          />
        </>
      )}

      {/* Add to Todos button - only for assistant messages */}
      {!readOnly && showTodosInbox && !isUser && (
        <IconButton
          icon={addedToTodos ? AppIcons.done : AppIcons.todos}
          label={addedToTodos ? t.todos.addedToTodos : t.todos.addToTodos}
          size="sm"
          onClick={() => {
            const text = getTextContent(message.content).slice(0, 60).trim();
            if (!text) return;
            useTodosStore.getState().createTodo({
              title: text,
              source: 'conversation',
              sourceConversationId: conversationId ?? undefined,
            });
            setAddedToTodos(true);
            setTimeout(() => setAddedToTodos(false), 1500);
          }}
        />
      )}

      {!readOnly && !isUser && conversationId && branchMessageId && <ConversationBranchButton conversationId={conversationId} messageId={branchMessageId} />}
    </div>
  );
}

// Edit input for user messages — card style
function EditInput({
  initialContent,
  delegateAgentName,
  skillName,
  onSave,
  onCancel
}: {
  initialContent: string;
  delegateAgentName?: string;
  skillName?: string;
  onSave: (content: string) => void;
  onCancel: () => void;
}) {
  const [text, setText] = useState(initialContent);
  const { t } = useI18n();
  const routingLabel = delegateAgentName
    ? `@${delegateAgentName}`
    : skillName
      ? `/${skillName}`
      : null;

  return (
    <div className="flex min-w-72 flex-col gap-3 rounded-panel border border-separator bg-surface p-3">
      {routingLabel && (
        <div className="flex items-center">
          <Tag>{routingLabel}</Tag>
        </div>
      )}
      <TextArea
        value={text}
        onChange={(e) => setText(e.target.value)}
        className="min-h-20 text-body"
        autoFocus
      />
      <div className="flex items-center justify-end gap-2">
        <Button variant="plain" onClick={onCancel}>
          {t.common.cancel}
        </Button>
        <Button variant="primary" icon={AppIcons.retry} onClick={() => onSave(text)}>
          {t.chat.saveAndResend}
        </Button>
      </div>
    </div>
  );
}

export default function MessageBubble({
  message,
  failure,
  failedRun,
  readOnly: locked,
  cloudRunning = false,
  hideAvatar = false,
  actionsOnly = false
}: {
  message: Message;
  failure?: React.ReactNode;
  /** The latest run of the cloud is this message's and failed, for `reason` when the server named one. */
  failedRun?: { reason?: RunFailureReason };
  readOnly?: boolean;
  /** The conversation's cloud task is on its way to the server, queued or running. */
  cloudRunning?: boolean;
  hideAvatar?: boolean;
  actionsOnly?: boolean;
}) {
  const { t } = useI18n();
  const isUser = message.role === 'user';
  const [isEditing, setIsEditing] = useState(false);
  const [isTextExpanded, setIsTextExpanded] = useState(false);
  const activeConv = useActiveConversation();
  const redoable = useCanRedoConversation(activeConv?.id);
  const runsHere = useRunsHere(activeConv?.id);
  // A message this computer still keeps is no part of the server's conversation.
  const keptHere = useCloudTaskStore(s => !!activeConv && !!s.messages[activeConv.id]?.some(({ messageId }) => messageId === message.id));
  const canRedo = !locked && redoable && (runsHere || !(keptHere || editsImage(activeConv?.messages ?? [], message)));
  // What is typed stays while the connection is away or the server has not answered.
  const inCloud = useCloudConversationId(activeConv?.id) !== undefined;
  const readOnly = locked || !runsHere;
  const isConvRunning = cloudRunning || activeConv?.status === 'running';
  const hasRunFailure = message.runState === 'failed' || message.runState === 'connection-failed' || failedRun !== undefined;
  // The application closed while this turn was running: what it produced is
  // kept, and the row offers to send the message again.
  const closedMidway = message.runState === 'interrupted' && message.runInterruptCause === 'app_exit';
  // The cloud went on with this turn where this copy could not follow it.
  const lostInCloud = message.runState !== 'interrupted' ? undefined
    : message.runInterruptCause === 'backupRestored' ? t.chat.runLostToBackup
      : message.runInterruptCause === 'connectionLost' ? t.chat.runLostToDisconnect : undefined;
  const cloudOriginal = useChatStore(s => (lostInCloud === undefined ? undefined
    : Object.values(s.conversationIndex).find(entry => entry.savedAs === activeConv?.id)?.id));
  // A team conversation continues from the interrupted row without cutting it
  // (handleTeamResume), so the row keeps its state; the offer belongs only to
  // the last request, and disappears once the continuation is sent.
  const teamResumeOffered = closedMidway && Boolean(activeConv?.teamId)
    && [...(activeConv?.messages ?? [])].reverse().find((m) => m.role === 'user' && !m.isSystem && !m.steered)?.id === message.id;
  // #549: an oversize turn can never succeed by retrying — the only way forward
  // is a fresh conversation, so the row swaps Retry for 「新建对话」.
  const isOversizeFailure = hasRunFailure && message.runErrorKind === 'payload_too_large';
  // #549: an oversize row states the limit in the label position, so only a
  // dispatch failure still needs a second line for its cause. 'sidecar_unavailable'
  // and a kind-less failure are 「发送失败」 + Retry alone; raw upstream `runError`
  // text stays hidden either way.
  const showFailureReason = hasRunFailure && message.runErrorKind === 'dispatch_failed';
  const handleNewConversationWithDraft = () => {
    // Text only: the store has no one-shot buffer for inline base64 images
    // (`addPendingAttachment` carries workspace paths, not attachments), so any
    // images on the failed turn are deliberately NOT carried over. See Task 7's
    // note on `setPendingInput` if an image buffer is ever added.
    // The same text Retry would send: the row holds the route's clean input,
    // so the `@expert` / `/skill` prefix has to go back on or the new turn
    // lands on the default route.
    const draft = reattachRoutingPrefix(getTextContent(message.content), message);
    const workspacePath = activeConv?.workspacePath;
    useChatStore.getState().startNewConversation();
    // startNewConversation() clears the workspace — right for a top-level 「新建任务」,
    // wrong here: this conversation is the same piece of work, and the text being
    // carried over can name paths inside that project. Restore it through the same
    // setter the workspace picker uses, so authorization is re-granted too.
    if (workspacePath) useWorkspaceStore.getState().setWorkspace(workspacePath);
    useSettingsStore.getState().setViewMode('chat');
    useChatStore.getState().setPendingInput(draft);
  };

  // A redo (edit-resend / regenerate / retry / resend) truncates the conversation
  // from the redone turn onward and runs the turn again. `redo` asks first when
  // later turns would be deleted or files of those turns can be restored; the
  // question is rendered with the bubble (`redoDialog`).
  const { redo, dialog: redoDialog } = useRedoTurn();

  const textContent = getTextContent(message.content);
  const imageBlocks = getImageBlocks(message.content);
  const convId = activeConv?.id;

  const handleEdit = () => {
    setIsEditing(true);
  };

  const handleSaveEdit = async (newContent: string) => {
    if (!convId) return;
    const imageAttachments = rebuildImageAttachments(message.content, `edit-${Date.now()}`);
    // Re-attach the original routing prefix (@expert or /skill) so the
    // edited resend stays on the same agent / skill — otherwise the message
    // falls back to the default `general` route and the expert is lost.
    const route = (text: string) => reattachRoutingPrefix(text, message);

    // The cut is this message: it and every later message go, and the run writes it anew.
    await redo({
      conversationId: convId,
      entry: 'edit-resend',
      cutMessageId: message.id,
      messageIds: [message.id],
      asked: { words: newContent, route, images: imageAttachments },
      // The provider may have been removed while the question was open.
      canProceed: () => ensureConversationModelUsable(useChatStore.getState().conversations[convId], t.chat),
      // The editor closes only now that the edited message is sent. Until then it stays, with
      // what was typed: a no to the question, a redo refused at the answer or a restore that
      // stopped loses nothing.
      onCommit: () => setIsEditing(false),
      start: (startHold) => {
        announceChatTurnScrollIntent({ conversationId: convId, source: 'edit-resend' });
        return runAgentLoopDispatched(convId, route(newContent), {
          initiatedBy: 'user',
          startHold,
          ...(imageAttachments ? { images: imageAttachments } : {}),
        });
      },
    });
  };

  // 「重试」 under a failed user message, and 「重新发送」 under a message the app
  // closed midway, run its turn again from this message; the step block's retry
  // of the same turn takes the same path (retryTurn).
  const handleRunRetry = async () => {
    if (!activeConv || message.role !== 'user') return;
    await retryTurn({
      conversation: activeConv,
      userMessage: message,
      entry: closedMidway ? 'resend' : 'retry',
      redo,
      chatText: t.chat,
    });
  };

  // 「继续」 under a team message the app closed midway: the leader continues
  // from what the conversation already holds, nothing is cut, and the run is
  // the user's own send.
  const handleTeamResume = async () => {
    if (!activeConv || message.role !== 'user') return;
    if (!ensureConversationModelUsable(activeConv, t.chat)) return;
    announceChatTurnScrollIntent({ conversationId: activeConv.id, source: 'run-retry' });
    await resumeTeamRunAfterRestart(activeConv.id);
  };

  const handleRegenerate = async () => {
    if (!convId || !activeConv) return;
    const messages = activeConv.messages;

    // Find the user message to regenerate from
    // If this message has a loopId, find the user message with the same loopId
    // Otherwise, fall back to finding the previous user message
    let userMsgToRegenerate: Message | undefined;

    if (message.loopId) {
      // Find the request of the run (a message steered into the run shares its
      // loopId but is not where the run starts)
      userMsgToRegenerate = messages.find(
        (m) => m.role === 'user' && m.loopId === message.loopId && !m.steered
      );
    }

    if (!userMsgToRegenerate) {
      // Fallback: find the previous user message by index
      const idx = messages.findIndex((m) => m.id === message.id);
      if (idx > 0) {
        userMsgToRegenerate = messages
          .slice(0, idx)
          .reverse()
          .find((m) => m.role === 'user' && !m.steered);
      }
    }

    if (userMsgToRegenerate) {
      const targetUserMsg = userMsgToRegenerate;
      // The cut below removes the messages steered into the run as well, so
      // the run is asked again with the request and everything steered into it.
      const userContent = runRequestText(messages, targetUserMsg, getTextContent(targetUserMsg.content));
      // Re-attach the original @expert / /skill prefix so the regenerated
      // turn stays on the same route — the user message stored content is
      // post-routing cleanInput, so the prefix is otherwise lost.
      const route = (text: string) => reattachRoutingPrefix(text, targetUserMsg);
      const imageAttachments = rebuildImageAttachments(targetUserMsg.content, `regen-${Date.now()}`);

      // Delete from the user message onwards and regenerate.
      await redo({
        conversationId: convId,
        entry: 'regenerate',
        cutMessageId: targetUserMsg.id,
        messageIds: [message.id, targetUserMsg.id],
        asked: { words: userContent, route, images: imageAttachments },
        // The provider may have been removed while the question was open.
        canProceed: () => ensureConversationModelUsable(useChatStore.getState().conversations[convId], t.chat),
        start: (startHold) => {
          announceChatTurnScrollIntent({ conversationId: convId, source: 'regenerate' });
          return runAgentLoopDispatched(convId, route(userContent), {
            initiatedBy: 'user',
            startHold,
            ...(imageAttachments ? { images: imageAttachments } : {}),
          });
        },
      });
    }
  };

  // Configured welcomes use the existing message layout without run actions.
  if (isIntroductionMessage(message)) {
    const identity = message.introduction!;
    return (
      <div className="flex gap-3 w-full overflow-hidden group" data-testid="expert-introduction" data-message-id={message.id}>
        <div className="shrink-0 mt-0.5">
          {identity.kind === 'team'
            ? <TeamAvatar avatar={identity.avatar} size="md" round />
            : <AgentAvatar agent={{ name: identity.agentName ?? identity.name, avatar: identity.avatar }} size="md" round />}
        </div>
        <div className="flex-1 min-w-0 overflow-hidden">
          <div className="mb-2 text-ui-sm text-label-tertiary">{identity.name}</div>
          <div className="break-words text-label select-text"><MarkdownRenderer content={textContent} /></div>
        </div>
      </div>
    );
  }

  // Actions only mode - just render the action buttons
  if (actionsOnly && !isUser) {
    if (!textContent.trim() && !message.thinking?.trim() && !message.toolCalls?.length && !message.mediaArtifacts?.length) return null;
    return (
      <div className="flex items-center gap-2">
        <MessageActions
          readOnly={locked}
          canRedo={canRedo}
          message={message}
          onEdit={() => {}}
          onRegenerate={handleRegenerate}
          isUser={false}
          conversationId={convId}
        />
        {message.timestamp && <MessageTimestamp timestamp={message.timestamp} />}
        {redoDialog}
      </div>
    );
  }

  if (isUser) {
    // Extract file attachments from user message text
    const { cleanText: userCleanText, attachmentPaths } = extractAttachments(textContent);
    return (
      <div className="flex justify-end w-full group" data-message-id={message.id}>
        <div className="flex max-w-[85%] flex-col items-end gap-2">
          {/* Image thumbnails — above the text bubble */}
          {imageBlocks.length > 0 && !isEditing && (
            <div className="flex flex-wrap justify-end gap-2">
              {imageBlocks.map((img, idx) => (
                <UserImageThumbnail
                  key={`${message.id}:image:${idx}`}
                  image={img}
                  images={imageBlocks}
                  index={idx}
                  messageId={message.id}
                />
              ))}
            </div>
          )}
          {/* File attachment chips — above the bubble */}
          {attachmentPaths.length > 0 && !isEditing && (
            <div className="flex flex-wrap justify-end gap-2">
              {attachmentPaths.map((path, idx) => (
                <UserAttachmentChip key={idx} filePath={path} />
              ))}
            </div>
          )}
          {/* Delegate agent badge — above the bubble */}
          {message.delegateAgent && (
            <div className="flex items-center justify-end gap-1 text-ui-sm text-label-secondary">
              <Icon icon={AppIcons.mention} size="sm" />
              <span className="font-medium">{message.delegateAgent.name}</span>
            </div>
          )}
          {isEditing && !locked && (runsHere || inCloud) ? (
            <EditInput
              // Sending the edit cuts the run's steered messages too: the
              // editor starts from the request and what was steered into it.
              initialContent={runRequestText(activeConv?.messages ?? [], message, textContent)}
              delegateAgentName={message.delegateAgent?.name}
              skillName={message.skill?.name}
              onSave={handleSaveEdit}
              onCancel={() => setIsEditing(false)}
            />
          ) : (
            <>
              {/* Hide bubble when there's no text and no skill badge (pure image message) */}
              {(userCleanText || message.skill) && (
                <div className="rounded-panel bg-fill px-4 py-2 text-label">
                  {/* Skill badge inside bubble */}
                  {message.skill && (
                    <div className="mb-1 flex items-center gap-1 text-ui-sm text-label-secondary">
                      <Icon icon={AppIcons.skill} size="sm" />
                      <span className="font-medium">/{message.skill.name}</span>
                    </div>
                  )}
                  {userCleanText && (() => {
                    const isLongText =
                      userCleanText.length > LONG_TEXT_CHARS ||
                      (userCleanText.match(/\n/g) ?? []).length >= LONG_TEXT_LINES;
                    return (
                      <div className="text-body break-words select-text">
                        {isLongText ? (
                          <>
                            {/* The bubble fill is translucent, so the fade is a mask on the text
                                (last 40px of the 128px preview) instead of a gradient painted over it. */}
                            <div className={cn(!isTextExpanded && 'max-h-32 overflow-hidden mask-b-from-22')}>
                              <MarkdownRenderer content={userCleanText} variant="user" />
                            </div>
                            <Button
                              variant="plain"
                              size="sm"
                              icon={isTextExpanded ? AppIcons.collapse : AppIcons.expand}
                              onClick={() => setIsTextExpanded(v => !v)}
                              className="-ml-2 mt-1"
                            >
                              {isTextExpanded ? t.chat.userMessageCollapse : t.chat.userMessageShowMore}
                            </Button>
                          </>
                        ) : (
                          <MarkdownRenderer content={userCleanText} variant="user" />
                        )}
                      </div>
                    );
                  })()}
                </div>
              )}
              {/* Reliable-run progress is internal (existing ruling, kept for #549):
                  waiting for the sidecar shows only the 「思考中」 activity row, and
                  only actionable failures belong under the user's message. */}
              {failure ?? (hasRunFailure && (
                <div className="max-w-2xl">
                  <InlineMessage
                    tone="danger"
                    action={canRedo && !isConvRunning && (isOversizeFailure ? (
                      <Button variant="secondary" size="sm" icon={AppIcons.newTaskFromMessage} onClick={handleNewConversationWithDraft}>
                        {t.chat.newConversationAction}
                      </Button>
                    ) : (
                      <Button variant="secondary" size="sm" icon={AppIcons.retry} onClick={handleRunRetry}>
                        {t.chat.runRetry}
                      </Button>
                    ))}
                  >
                    <div className="flex flex-col gap-1">
                      <span>
                        {isOversizeFailure && t.chat.payloadTooLarge}
                        {!isOversizeFailure && (message.runState === 'connection-failed' ? t.chat.runConnectionFailed : t.chat.runFailed)}
                      </span>
                      {failedRun?.reason && (
                        <p className="break-words text-ui-sm text-label-secondary">{runFailureText(failedRun.reason)}</p>
                      )}
                      {showFailureReason && message.runError && (
                        <p className="break-words text-ui-sm text-label-secondary">
                          {message.runError}
                        </p>
                      )}
                      {message.runErrorDetails && <RunErrorDetails details={message.runErrorDetails} />}
                    </div>
                  </InlineMessage>
                </div>
              ))}
              {lostInCloud !== undefined && convId && (
                <div className="max-w-2xl">
                  <InlineMessage
                    tone="info"
                    action={!readOnly && !isConvRunning && (
                      <Button variant="secondary" size="sm" onClick={() => void copyToField(convId, textContent, message.content)}>
                        {t.chat.copyToComposer}
                      </Button>
                    )}
                  >
                    {lostInCloud} {t.chat.runLostSendAgain}
                    {cloudOriginal !== undefined && (
                      <Pressable className="ml-1 rounded-control text-link" onClick={() => void useChatStore.getState().switchConversation(cloudOriginal)}>
                        {t.cloud.openThatConversation}
                      </Pressable>
                    )}
                  </InlineMessage>
                </div>
              )}
              {closedMidway && (!activeConv?.teamId || teamResumeOffered) && (
                <div className="max-w-2xl">
                  <InlineMessage
                    tone="info"
                    action={(activeConv?.teamId ? !readOnly : canRedo) && !isConvRunning && (activeConv?.teamId ? (
                      <Button variant="secondary" size="sm" icon={AppIcons.continue} onClick={handleTeamResume}>
                        {t.team.resumeAfterRestartAction}
                      </Button>
                    ) : (
                      <Button variant="secondary" size="sm" icon={AppIcons.retry} onClick={handleRunRetry}>
                        {t.chat.runResend}
                      </Button>
                    ))}
                  >
                    {t.chat.runClosedMidway}
                  </InlineMessage>
                </div>
              )}
              {/* Actions + timestamp row below bubble */}
              <div className="flex items-center gap-2">
                {!isConvRunning && (
                  <MessageActions
                    readOnly={locked}
                    canRedo={canRedo}
                    conversationId={convId}
                    message={message}
                    // A steered message has no edit: the run it joined cannot be
                    // replayed up to that step; edit the run's request instead.
                    onEdit={message.steered ? undefined : handleEdit}
                    onRegenerate={handleRegenerate}
                    isUser={true}
                  />
                )}
                {message.timestamp && <MessageTimestamp timestamp={message.timestamp} />}
              </div>
            </>
          )}
        </div>
        {redoDialog}
      </div>
    );
  }

  // Assistant message - when hideAvatar is true, render content only (used in MessageGroup)
  if (hideAvatar) {
    return (
      <div className="assistant-turn">
        {/* Thinking block if present */}
        {message.thinking && <ThinkingBlock thinking={message.thinking} />}

        {textContent && (
          <div className="break-words text-label select-text">
            <MarkdownRenderer content={textContent} streaming={message.isStreaming} />
          </div>
        )}
        {/* Tool calls - grouped in a single collapsible block */}
        {message.toolCalls && message.toolCalls.length > 0 && (
          <ToolCallsGroup toolCalls={message.toolCalls} conversationId={convId} />
        )}
        {/* Inline images from non-CU tool results (e.g. read_file QR codes) */}
        {message.toolCalls && message.toolCalls.length > 0 && (
          <InlineToolResultImages toolCalls={message.toolCalls} conversationId={convId} />
        )}
        {message.isStreaming && <span aria-hidden="true" className="ml-1 inline-block h-4 w-0.5 bg-label-secondary align-text-bottom" />}

        {/* 只显示输出：这条消息上的数字来自旧口径，用量页读的是新账本，
            同屏显示两个输入数会对不上（任务书 U08）。输出两边含义一致。 */}
        {message.usage && !message.isStreaming && message.usage.outputTokens != null && (
          <div className="mt-2 text-caption text-label-tertiary">
            {`${t.chat.outputTokens}: ${message.usage.outputTokens.toLocaleString()}`}
          </div>
        )}

        {/* Actions - show on hover when not streaming */}
        {!message.isStreaming && !isConvRunning && (
          <div className="mt-2 flex items-center gap-2">
            <MessageActions
              readOnly={locked}
              canRedo={canRedo}
              message={message}
              onEdit={() => {}}
              onRegenerate={handleRegenerate}
              isUser={false}
              conversationId={convId}
            />
            {message.timestamp && <MessageTimestamp timestamp={message.timestamp} />}
          </div>
        )}
        {redoDialog}
      </div>
    );
  }

  return (
    <div className="flex gap-3 w-full overflow-hidden group">
      {/* ABU Avatar - 小布丁人 */}
      <div className="shrink-0 mt-0.5">
        <div className="w-7 h-7 rounded-full overflow-hidden">
          <img src={abuAvatar} alt="Abu" className="w-full h-full object-cover" />
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 min-w-0 overflow-hidden">
        {/* Thinking block if present */}
        {message.thinking && <ThinkingBlock thinking={message.thinking} />}

        {textContent && (
          <div className="break-words text-label select-text">
            <MarkdownRenderer content={textContent} streaming={message.isStreaming} />
          </div>
        )}
        {/* Tool calls - grouped in a single collapsible block */}
        {message.toolCalls && message.toolCalls.length > 0 && (
          <ToolCallsGroup toolCalls={message.toolCalls} conversationId={convId} />
        )}
        {/* Inline images from non-CU tool results (e.g. read_file QR codes) */}
        {message.toolCalls && message.toolCalls.length > 0 && (
          <InlineToolResultImages toolCalls={message.toolCalls} conversationId={convId} />
        )}
        {message.isStreaming && <span aria-hidden="true" className="ml-1 inline-block h-4 w-0.5 bg-label-secondary align-text-bottom" />}

        {/* 只显示输出：这条消息上的数字来自旧口径，用量页读的是新账本，
            同屏显示两个输入数会对不上（任务书 U08）。输出两边含义一致。 */}
        {message.usage && !message.isStreaming && message.usage.outputTokens != null && (
          <div className="mt-2 text-caption text-label-tertiary">
            {`${t.chat.outputTokens}: ${message.usage.outputTokens.toLocaleString()}`}
          </div>
        )}

        {/* Actions - show on hover when not streaming */}
        {!message.isStreaming && !isConvRunning && (
          <div className="mt-2 flex items-center gap-2">
            <MessageActions
              readOnly={locked}
              canRedo={canRedo}
              message={message}
              onEdit={() => {}}
              onRegenerate={handleRegenerate}
              isUser={false}
              conversationId={convId}
            />
            {message.timestamp && <MessageTimestamp timestamp={message.timestamp} />}
          </div>
        )}
      </div>
      {redoDialog}
    </div>
  );
}
