import { grantBrowserPermissionTargets } from '@/core/permissions/browserPermissionConfig';
import { isRetryableTeamIdentity } from '@/core/agent/teamConfirmationIdentity';
import { teamTaskRuleCategory } from '@/core/agent/teamApprovalScope';
import { forgiveMember, resetDispatchCount } from '@/core/team/teamRunBounds';
import { memo, useMemo, useState } from 'react';
import { Button } from '@/components/ds/button';
import { AppIcons } from '@/components/ds/icons';
import { InlineMessage } from '@/components/ds/inline-message';
import { StatusIcon } from '@/components/ds/status-icon';
import { useI18n, format } from '@/i18n';
import { cn } from '@/lib/utils';
import { useChatStore } from '@/stores/chatStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { mayOfferPersistentGrant } from '@/core/permissions/alwaysAskPolicy';
import {
  pendingFor,
  useTeamConfirmationStore,
  type StoppedDispatch,
  type TeamConfirmation,
} from '@/stores/teamConfirmationStore';
import { enqueueUserInput } from '@/core/agent/userInputQueue';
import { forgiveTeamBrowserDenials, runAgentLoopDispatched } from '@/core/agent/agentLoopRunner';
import { describeTaskRuleScope } from './teamTaskRuleScope';

/**
 * "需要你确认" strip for a team conversation: every action the run refused
 * because nobody could confirm it, and every hand-off the task's bounds
 * stopped. A request can be allowed once, allowed for the rest of the team
 * task (same member, same kind of request — see teamApprovalScope.ts), or,
 * for a site, allowed from now on; "this task" allowances are listed at the
 * bottom and can be revoked.
 */
function TeamConfirmationsStrip({ conversationId }: { conversationId: string }) {
  const { t } = useI18n();
  const [saving, setSaving] = useState<string | null>(null);
  const [saveFailed, setSaveFailed] = useState(false);
  const pending = useTeamConfirmationStore((s) => s.pending);
  const items = useMemo(() => pendingFor(pending, conversationId), [pending, conversationId]);
  const taskRules = useTeamConfirmationStore((s) => s.taskRules);
  const stopped = useTeamConfirmationStore((s) => s.stopped);
  /**
   * Read REACTIVELY, not through `getState()`: a row in `pending` is persisted
   * and can outlive the verdict it was captured under, so the button has to
   * follow the CURRENT one. Subscribing here also means revoking the site in
   * Settings (or blocking it from a dialog in another conversation) retracts
   * the button live, without this strip remounting.
   */
  const permissions = useSettingsStore((s) => s.browserPermissionConfigV2);
  const rules = Object.entries(taskRules).filter(([, rule]) => rule.item.conversationId === conversationId);
  const stoppedItems = Object.values(stopped)
    .filter((entry) => entry.conversationId === conversationId)
    .sort((a, b) => a.createdAt - b.createdAt);
  const readOnly = useChatStore(s => s.conversations[conversationId]?.readOnly);
  if (readOnly || (items.length === 0 && rules.length === 0 && stoppedItems.length === 0)) return null;

  const followUp = (text: string, teamConfirmationRetryId?: string) => {
    const conversation = useChatStore.getState().conversations[conversationId];
    if (conversation?.readOnly) return;
    if (conversation?.status === 'running') {
      enqueueUserInput(conversationId, text, false, teamConfirmationRetryId, true);
      return;
    }
    void runAgentLoopDispatched(conversationId, text, { initiatedBy: 'user', teamConfirmationRetryId, continuesTeamTask: true }).catch(() => {
      // Runtime grants are cleared by dispatch's finally; an unrelated later
      // message cannot pick up this failed retry's approval.
    });
  };
  const memberLabel = (item: TeamConfirmation) => item.member ?? t.team.confirmationLeader;
  /** What the user reads on the row. A browser request's detail is a tool name, kept for the leader's follow-up only. */
  const actionText = (item: TeamConfirmation) => {
    if (item.kind !== 'browser' && item.kind !== 'browser-upload') return item.detail;
    if (item.browserPermissionResource === 'script') return t.team.confirmationBrowserScript;
    if (item.browserPermissionResource === 'upload') return t.team.confirmationBrowserUpload;
    return t.team.confirmationBrowserBrowse;
  };
  const categoryOf = (item: TeamConfirmation) =>
    isRetryableTeamIdentity(item.identity) ? teamTaskRuleCategory(item) : null;
  const approvableForTask = items.filter((item) => categoryOf(item) !== null);

  const approveOnce = (item: TeamConfirmation) => {
    const selection = useTeamConfirmationStore.getState().selectRetry(item.id);
    if (!selection) return;
    forgiveTeamBrowserDenials(conversationId);
    followUp(format(t.team.confirmationApprovedFollowUp, { member: memberLabel(item), detail: item.detail }), selection);
  };
  const approveTask = (item: TeamConfirmation) => {
    if (!useTeamConfirmationStore.getState().approveForTask(item.id)) return;
    forgiveTeamBrowserDenials(conversationId);
    followUp(t.team.confirmationApprovedTaskFollowUp);
  };
  const approveAll = () => {
    if (useTeamConfirmationStore.getState().approveAllForTask(conversationId) > 0) {
      forgiveTeamBrowserDenials(conversationId);
      followUp(t.team.confirmationApprovedTaskFollowUp);
    }
  };
  /**
   * The per-site grant is offered strictly where the desktop dialog would
   * offer it: the requester has to have allowed a standing grant,
   * `mayOfferPersistentGrant` may only lower that — never raise it, and the
   * user must not have BLOCKED the origin. No new authorization semantics
   * live here.
   *
   * The block check is what keeps this surface from being the one place a
   * verdict can be undone without showing it: a denied site never reaches a
   * dialog at all, and the Settings row names what it is changing, while this
   * row's payload is frozen at the moment the call was refused.
   */
  const canOfferSite = (item: TeamConfirmation) =>
    (item.kind === 'browser' || item.kind === 'browser-upload') && !!item.browserOrigin
    && mayOfferPersistentGrant({ level: item.level ?? 'warn', kind: item.kind, allowPersistentGrant: item.allowPersistentGrant })
    && !!item.browserPermissionResource && !!item.browserPermissionTargets?.length
    && grantBrowserPermissionTargets(permissions, item.browserPermissionResource, item.browserPermissionTargets) !== null;
  const siteGrantLabel = (item: TeamConfirmation) => item.browserPermissionResource === 'upload'
    ? t.settings.browserResourceGrantUpload
    : item.browserPermissionResource === 'script'
      ? t.settings.browserResourceGrantScript
      : t.settings.browserResourceGrantBrowse;
  const allowSite = async (item: TeamConfirmation) => {
    if (saving || !canOfferSite(item)) return;
    const current = () => useTeamConfirmationStore.getState().pending[item.id] === item;
    setSaving(item.id); setSaveFailed(false);
    const saved = await useSettingsStore.getState().grantBrowserPermissionTargets(item.browserPermissionResource!, item.browserPermissionTargets!, current);
    setSaving(null);
    if (saved && current()) approveOnce(item);
    else if (current()) setSaveFailed(true);
  };
  const reject = (item: TeamConfirmation) => {
    useTeamConfirmationStore.getState().remove(item.id);
    followUp(format(t.team.confirmationRejectedFollowUp, { member: memberLabel(item), detail: item.detail }));
  };
  const tryAnotherWay = (entry: StoppedDispatch) => {
    if (entry.reason === 'member_blocked' && entry.member) forgiveMember(entry.taskId, entry.member);
    else resetDispatchCount(entry.taskId);
    useTeamConfirmationStore.getState().removeStopped(entry.id);
    followUp(t.team.stoppedTryAnotherWayFollowUp);
  };
  const skip = (entry: StoppedDispatch) => {
    useTeamConfirmationStore.getState().removeStopped(entry.id);
    followUp(t.team.stoppedSkipFollowUp);
  };

  return (
    <div className="mx-3 mb-2 rounded-panel border border-separator bg-surface px-3 py-2" data-testid="team-confirmations-strip">
      {items.length + stoppedItems.length > 0 && (
        <div className="mb-1 flex items-center gap-2 text-ui font-medium text-label">
          <StatusIcon tone="warning" size="sm" />
          <span className="flex-1">{format(t.team.confirmationStripTitle, { n: items.length + stoppedItems.length })}</span>
          {items.length >= 2 && approvableForTask.length > 0 && (
            <Button variant="secondary" size="sm" disabled={saving !== null} onClick={approveAll}>
              {t.team.confirmationApproveAll}
            </Button>
          )}
        </div>
      )}
      {saveFailed && <div className="mb-1"><InlineMessage tone="danger">{t.settings.browserSaveFailed}</InlineMessage></div>}
      <ul className="max-h-60 space-y-2 overflow-y-auto pr-1">
        {items.map((item) => {
          const retryable = isRetryableTeamIdentity(item.identity);
          const category = categoryOf(item);
          const offerSite = retryable && canOfferSite(item);
          return (
            <li key={item.id} className="flex flex-wrap items-center gap-2" data-testid="team-confirmation-item">
              <div className="w-full min-w-0 text-ui-sm text-label-secondary">
                <span className="text-label">{memberLabel(item)}</span>
                <span>{t.team.confirmationSeparator}</span>
                {actionText(item) === item.detail
                  ? <code className="line-clamp-2 break-all align-top font-code text-caption" title={item.detail}>{item.detail}</code>
                  : <span className="text-label">{actionText(item)}</span>}
                {item.kind === 'file' && <div>{item.capability === 'write'
                  ? (item.additionalCapabilities?.includes('read') ? t.team.confirmationWriteRead : t.team.confirmationWrite)
                  : t.team.confirmationRead}</div>}
                {item.identity && (item.kind === 'command' || item.kind === 'file') && <div>{t.team.confirmationCwd}: <code className="font-code text-caption">{item.identity.cwd ?? t.team.confirmationDefaultCwd}</code></div>}
                {item.browserOrigin && <div>{t.team.confirmationOrigin}: <code className="font-code text-caption">{item.browserOrigin}</code></div>}
                {item.browserPermissionTargets?.filter((target) => target.embeddedIn).map((target, index) =>
                  <div key={index}><code className="font-code text-caption">{target.origin} ({target.embeddedIn})</code></div>)}
                {!retryable && <div>{t.team.confirmationExpired}</div>}
                {item.reason && <span className="ml-1 text-label-tertiary" title={item.reason}>（{item.reason.slice(0, 40)}{item.reason.length > 40 ? '…' : ''}）</span>}
              </div>
              {retryable && (
                <Button
                  variant={category ? 'secondary' : 'primary'}
                  size="sm"
                  icon={category ? undefined : AppIcons.done}
                  onClick={() => approveOnce(item)}
                  disabled={saving !== null}
                  aria-label={`${t.team.confirmationApprove}: ${actionText(item)}`}
                >
                  {t.team.confirmationApprove}
                </Button>
              )}
              {category && (
                <Button
                  variant="primary"
                  size="sm"
                  icon={AppIcons.done}
                  onClick={() => approveTask(item)}
                  disabled={saving !== null}
                  data-primary="true"
                  aria-label={`${t.team.confirmationApproveTask}: ${actionText(item)}`}
                >
                  {t.team.confirmationApproveTask}
                </Button>
              )}
              {offerSite && (
                <Button
                  variant="secondary"
                  size="sm"
                  // Its own save is running: busy, so the focus stays on it. While the grant of
                  // another request is saved it is unavailable, like the other answers.
                  busy={saving === item.id}
                  disabled={saving !== null && saving !== item.id}
                  onClick={() => void allowSite(item)}
                  data-testid="team-confirmation-allow-site"
                  aria-label={siteGrantLabel(item)}
                >
                  {siteGrantLabel(item)}
                </Button>
              )}
              <Button
                variant="secondary"
                size="sm"
                icon={AppIcons.close}
                onClick={() => reject(item)}
                aria-label={`${t.team.confirmationReject}: ${actionText(item)}`}
              >
                {t.team.confirmationReject}
              </Button>
              {category && (
                <div className="w-full text-ui-sm text-label-tertiary">
                  {describeTaskRuleScope(item, memberLabel(item), t.team)}
                </div>
              )}
            </li>
          );
        })}
        {stoppedItems.map((entry) => (
          <li key={entry.id} className="flex flex-wrap items-center gap-2" data-testid="team-stopped-item">
            <div className="w-full min-w-0 text-ui-sm text-label-secondary">
              {entry.reason === 'member_blocked'
                ? format(t.team.stoppedMemberBlocked, { member: entry.member ?? t.team.confirmationLeader, n: entry.count })
                : format(t.team.stoppedRunCap, { n: entry.count })}
              {entry.lastFailure && <div className="text-label-tertiary">{format(t.team.stoppedLastFailure, { reason: entry.lastFailure })}</div>}
            </div>
            <Button variant="primary" size="sm" onClick={() => tryAnotherWay(entry)}>
              {t.team.stoppedTryAnotherWay}
            </Button>
            <Button variant="secondary" size="sm" onClick={() => skip(entry)}>
              {t.team.stoppedSkip}
            </Button>
          </li>
        ))}
      </ul>
      {rules.length > 0 && (
        <div className={cn('text-ui-sm text-label-secondary',
          items.length + stoppedItems.length > 0 && 'mt-2 border-t border-separator pt-2')}>
          <div className="mb-1 text-label">{t.team.confirmationTaskRules}</div>
          {rules.map(([id, rule]) => {
            const scope = describeTaskRuleScope(rule.item, memberLabel(rule.item), t.team);
            return (
              <div key={id} className="flex items-center gap-2">
                <span className="min-w-0 flex-1">{scope}</span>
                <Button
                  variant="plain"
                  size="sm"
                  aria-label={`${t.team.confirmationRevoke}: ${scope}`}
                  onClick={() => useTeamConfirmationStore.getState().revoke(id)}
                >
                  {t.team.confirmationRevoke}
                </Button>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ChatView re-renders on every streamed token; the strip's own inputs do not change then.
export default memo(TeamConfirmationsStrip);
