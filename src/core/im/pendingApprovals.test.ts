// The IM approval primitive — "ask a human over chat" for unattended runs.
//
// Two hazards drive almost every case here:
//  1. FALSE POSITIVES in the reply matcher. WorkBuddy's IM approval matched
//     substrings and let an emoji ("🚭") approve an action nobody approved.
//     The negatives below (`同意书在哪`, `同意👍`, a long sentence containing
//     the word) are the point of the whole-message rule, not decoration.
//  2. IM SPAM from a chatty tool. `execute_js` can be called dozens of times
//     in one run; without coalescing every call would push a separate approval
//     message. One outstanding request per (conversation, run, origin, class),
//     answer cached for the rest of the run.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { NormalizedIMMessage } from './inboundRouter';
import type { UnattendedConfirmationRequest } from '../permissions/unattendedConfirmation';
import {
  __resetUnattendedConfirmationForTests,
  createUnattendedConfirmation,
  resolveUnattendedConfirmation,
} from '../permissions/unattendedConfirmation';
import { clearLoopContext, setLoopContext } from '../agent/permissionBridge';
import { useIMChannelStore } from '../../stores/imChannelStore';
import type { IMSession } from '../../types/imChannel';
import { format, getI18n } from '../../i18n';
import zhCN from '../../i18n/locales/zh-CN';
import enUS from '../../i18n/locales/en-US';

/** Let the outbound send (a mocked promise chain) settle so the pending entry
 *  is registered. The primitive deliberately sends BEFORE it registers, so a
 *  single microtask is not enough. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

type SendCall = [{ outputChannelId?: string; outputChatId?: string; target?: string }, { content: string }];
function sendCalls(): SendCall[] {
  return mocks.send.mock.calls as unknown as SendCall[];
}
/** Prompts only. Outcome receipts go through the same sender, so a raw call
 *  count would silently conflate "asked twice" with "asked once, reported". */
function promptSends(): SendCall[] {
  return sendCalls().filter((c) => c[1].content.startsWith('⚠️'));
}
function receiptSends(): string[] {
  return sendCalls().filter((c) => !c[1].content.startsWith('⚠️')).map((c) => c[1].content);
}

const mocks = vi.hoisted(() => ({
  send: vi.fn(async () => ({ success: true as boolean, error: undefined as string | undefined })),
  publish: vi.fn(() => 'ntc_test'),
}));

vi.mock('./outputSender', () => ({
  outputSender: { send: (...a: unknown[]) => mocks.send(...(a as [])) },
}));

vi.mock('../notice/bus', () => ({
  publish: (...a: unknown[]) => mocks.publish(...(a as [])),
}));

import {
  APPROVAL_TIMEOUT_MS,
  CONTENT_REPLAY_WINDOW_MS,
  MAX_PENDING_APPROVALS_PER_CONVERSATION,
  SEND_TIMEOUT_MS,
  __resetPendingApprovalsForTests,
  classifyApprovalReply,
  getImApprovalTimeoutMs,
  imApprovalResolver,
  installImApprovalResolver,
  pendingApprovalCountForTests,
  requestImApproval,
  requestImApprovalDetailed,
  resolveImTargetForConversation,
  sanitizeUntrustedPromptField,
  setImApprovalTimeoutMs,
  tryConsumeApprovalReply,
} from './pendingApprovals';

const CONV = 'conv-im-1';
const CHAT = 'chat-1';
const SENDER = 'user-1';

function session(overrides: Partial<IMSession> = {}): IMSession {
  return {
    key: 'feishu:chat-1:window',
    channelId: 'ch-1',
    conversationId: CONV,
    lastActiveAt: 1,
    messageCount: 1,
    userId: SENDER,
    userName: 'Someone',
    capability: 'full',
    platform: 'feishu',
    chatId: CHAT,
    ...overrides,
  };
}

function inbound(text: string, overrides: Partial<NormalizedIMMessage> = {}): NormalizedIMMessage {
  return {
    senderId: SENDER,
    senderName: 'Someone',
    text,
    isMention: false,
    isDirect: true,
    chatId: CHAT,
    platform: 'feishu',
    replyContext: { platform: 'feishu', chatId: CHAT },
    raw: {},
    ...overrides,
  };
}

/** An answer carrying the platform message id Feishu attaches in production.
 *  Two DISTINCT answers sent in the same instant must not read as one replayed
 *  message, and the id is what tells them apart. */
function answer(text: string, messageId: string): NormalizedIMMessage {
  return inbound(text, { replyContext: { platform: 'feishu', chatId: CHAT, messageId } });
}

/** A gate-shaped seam request: what `registry.ts` hands the resolver for an
 *  unattended browser action whose operation class resolved to 'ask'. */
function seamRequest(
  overrides: Partial<UnattendedConfirmationRequest> = {},
): UnattendedConfirmationRequest {
  return {
    info: {
      command: '浏览器操作: abu-browser__execute_js (https://example.com)',
      level: 'warn',
      reason: 'runs a script in the page',
      kind: 'browser',
      browserOperationClass: 'scripting',
      browserOrigin: 'https://example.com',
      allowPersistentGrant: false,
    },
    source: 'scheduler',
    conversationId: CONV,
    runKey: 'loop-1',
    ...overrides,
  };
}

beforeEach(() => {
  mocks.send.mockReset().mockResolvedValue({ success: true, error: undefined });
  mocks.publish.mockReset().mockReturnValue('ntc_test');
  __resetPendingApprovalsForTests();
  __resetUnattendedConfirmationForTests();
  useIMChannelStore.setState({ sessions: {}, archivedSessions: {} });
});

afterEach(() => {
  __resetPendingApprovalsForTests();
  __resetUnattendedConfirmationForTests();
  vi.useRealTimers();
});

// ── 1. Reply classification ────────────────────────────────────────────────

describe('classifyApprovalReply', () => {
  it.each([
    '同意', '允许', '批准', 'yes',
    'YES', 'Yes',                  // case-insensitive
    '  同意  ',                    // trimmed
    'ｙｅｓ',                       // full-width normalized
    '同意。', '同意！', 'yes.',     // trailing terminal punctuation only
  ])('reads %j as an approval', (text) => {
    expect(classifyApprovalReply(text)).toBe('approve');
  });

  it.each([
    '拒绝', '不同意', '不行', 'no', 'n', 'NO', 'N', ' 拒绝 ', '拒绝！', 'ｎｏ',
  ])('reads %j as a denial', (text) => {
    expect(classifyApprovalReply(text)).toBe('deny');
  });

  it.each([
    // The WorkBuddy trap: a message that merely CONTAINS the word.
    '同意书在哪',
    '同意书',
    '我同意这个方案，你先去把报告拉下来',
    '不同意吗',
    '同意吗',
    // Emoji is not punctuation — an emoji-decorated word is not a bare answer.
    '同意👍',
    '👍',
    '🚭',
    'yes please',
    'okay',
    // Dropped from APPROVE after review: ubiquitous chat filler, and the deny
    // set has no equivalent, so accepting them skewed the matcher toward "yes".
    'ok', 'OK', 'Ok', 'ＯＫ', 'ok.', 'y', 'Y', 'ｙ',
    // Long text that happens to start with the word.
    '同意，但是先确认一下这个站点是不是我们自己的，另外顺便把上周的数据也导出来',
    // Empty / whitespace / unrelated.
    '', '   ', '好的', '嗯', 'maybe', 'noop', 'nope',
  ])('does not treat %j as an answer', (text) => {
    expect(classifyApprovalReply(text)).toBeNull();
  });

  it('never lets 不同意 read as 同意 (no substring matching)', () => {
    expect(classifyApprovalReply('不同意')).toBe('deny');
    expect(classifyApprovalReply('同意')).toBe('approve');
  });
});

// ── 1b. Prompt copy ────────────────────────────────────────────────────────

describe('approval prompt copy', () => {
  // The prompt is the ONLY place a user learns that a bare word is expected.
  // A translation that drops that instruction turns every approval into a
  // 10-minute timeout, so both locales are pinned.
  it.each([
    ['zh-CN', zhCN.imChannel.approvalPrompt, '同意', '拒绝'],
    ['en-US', enUS.imChannel.approvalPrompt, 'yes', 'no'],
  ])('%s names the action, both answers and the deadline', (_locale, template, ok, nope) => {
    expect(template).toContain('{action}');
    expect(template).toContain('{reason}');
    expect(template).toContain('{minutes}');
    expect(template).toContain(ok);
    expect(template).toContain(nope);
    // Whatever words the copy offers must actually be answers the matcher
    // accepts — copy and matcher drifting apart is a silent dead end.
    expect(classifyApprovalReply(ok)).toBe('approve');
    expect(classifyApprovalReply(nope)).toBe('deny');
  });
});

// ── 2. resolveImTargetForConversation ──────────────────────────────────────

describe('resolveImTargetForConversation', () => {
  it('finds the active IM session that owns the conversation', () => {
    useIMChannelStore.setState({ sessions: { 'k1': session() }, archivedSessions: {} });

    expect(resolveImTargetForConversation(CONV)).toEqual({
      platform: 'feishu',
      channelId: 'ch-1',
      chatId: CHAT,
      senderId: SENDER,
    });
  });

  it('falls back to an archived session (the chat still exists)', () => {
    useIMChannelStore.setState({
      sessions: {},
      archivedSessions: { 'k1': session({ chatId: 'chat-archived' }) },
    });

    expect(resolveImTargetForConversation(CONV)?.chatId).toBe('chat-archived');
  });

  it('returns null when no IM session is bound to the conversation', () => {
    useIMChannelStore.setState({ sessions: { 'k1': session({ conversationId: 'other' }) } });

    expect(resolveImTargetForConversation(CONV)).toBeNull();
  });

  it('returns null when the binding carries no chat to reply to', () => {
    useIMChannelStore.setState({ sessions: { 'k1': session({ chatId: '' }) } });

    expect(resolveImTargetForConversation(CONV)).toBeNull();
  });
});

// ── 3. requestImApproval ───────────────────────────────────────────────────

describe('requestImApproval', () => {
  const target = { platform: 'feishu', channelId: 'ch-1', chatId: CHAT, senderId: SENDER };

  it('pushes exactly one outbound message carrying the prompt', async () => {
    const promise = requestImApproval({
      conversationId: CONV, imTarget: target, prompt: 'PROMPT-TEXT',
    });
    await settle();

    expect(mocks.send).toHaveBeenCalledTimes(1);
    const [output, message] = mocks.send.mock.calls[0] as unknown as [
      { target: string; outputChannelId: string; outputChatId: string },
      { content: string },
    ];
    expect(output.target).toBe('im_channel');
    expect(output.outputChannelId).toBe('ch-1');
    expect(output.outputChatId).toBe(CHAT);
    expect(message.content).toContain('PROMPT-TEXT');

    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(promise).resolves.toBe('approved');
  });

  it('resolves denied on a 拒绝 reply', async () => {
    const promise = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'p' });
    await settle();

    expect(tryConsumeApprovalReply(inbound('拒绝'))).toBe(true);
    await expect(promise).resolves.toBe('denied');
  });

  it('times out to "timeout" and removes the pending entry', async () => {
    vi.useFakeTimers();
    const promise = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'p' });
    await vi.advanceTimersByTimeAsync(1);
    expect(pendingApprovalCountForTests()).toBe(1);

    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);

    await expect(promise).resolves.toBe('timeout');
    expect(pendingApprovalCountForTests()).toBe(0);
  });

  it('does not consume a LATE reply — it is an ordinary message, forward it', async () => {
    vi.useFakeTimers();
    const promise = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'p' });
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
    await expect(promise).resolves.toBe('timeout');

    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(false);
  });

  it('leaves the approval pending when the message is not an answer', async () => {
    const promise = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'p' });
    await settle();

    expect(tryConsumeApprovalReply(inbound('同意书在哪'))).toBe(false);
    expect(pendingApprovalCountForTests()).toBe(1);

    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(promise).resolves.toBe('approved');
  });

  it('ignores an answer from a different chat', async () => {
    const promise = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'p' });
    await settle();

    expect(tryConsumeApprovalReply(inbound('同意', { chatId: 'other-chat' }))).toBe(false);
    expect(tryConsumeApprovalReply(inbound('同意', { platform: 'slack' }))).toBe(false);
    expect(pendingApprovalCountForTests()).toBe(1);

    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(promise).resolves.toBe('approved');
  });

  it('ignores a bystander in a group chat when the binding names the asker', async () => {
    const promise = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'p' });
    await settle();

    expect(tryConsumeApprovalReply(inbound('同意', { senderId: 'someone-else' }))).toBe(false);
    expect(pendingApprovalCountForTests()).toBe(1);

    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(promise).resolves.toBe('approved');
  });

  it('denies when the outbound push fails — an undelivered ask is not an ask', async () => {
    mocks.send.mockResolvedValue({ success: false, error: 'boom' });

    await expect(
      requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'p' }),
    ).resolves.toBe('denied');
    expect(pendingApprovalCountForTests()).toBe(0);
  });

  it('denies without sending when the target has no channel', async () => {
    await expect(
      requestImApproval({
        conversationId: CONV,
        imTarget: { platform: 'feishu', chatId: CHAT },
        prompt: 'p',
      }),
    ).resolves.toBe('denied');
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('caps outstanding prompts per conversation and notifies instead', async () => {
    const started: Promise<string>[] = [];
    for (let i = 0; i < MAX_PENDING_APPROVALS_PER_CONVERSATION; i++) {
      started.push(requestImApproval({ conversationId: CONV, imTarget: target, prompt: `p${i}` }));
    }
    await settle();
    expect(pendingApprovalCountForTests()).toBe(MAX_PENDING_APPROVALS_PER_CONVERSATION);

    const overflow = await requestImApproval({
      conversationId: CONV, imTarget: target, prompt: 'one too many',
    });

    expect(overflow).toBe('denied');
    expect(mocks.send).toHaveBeenCalledTimes(MAX_PENDING_APPROVALS_PER_CONVERSATION);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    expect(
      (mocks.publish.mock.calls[0] as unknown as [{ type: string }])[0].type,
    ).toBe('permission_request');

    // Drain so the test does not leave dangling timers.
    __resetPendingApprovalsForTests();
    await Promise.all(started);
  });

  it('answers the OLDEST outstanding prompt first', async () => {
    const first = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'first' });
    await settle();
    const second = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'second' });
    await settle();

    expect(tryConsumeApprovalReply(inbound('拒绝'))).toBe(true);
    await expect(first).resolves.toBe('denied');
    expect(pendingApprovalCountForTests()).toBe(1);

    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(second).resolves.toBe('approved');
  });
});

// ── 4. The resolver (the seam implementation) ──────────────────────────────

describe('imApprovalResolver', () => {
  beforeEach(() => {
    useIMChannelStore.setState({ sessions: { k1: session() }, archivedSessions: {} });
  });

  it('asks over IM and approves on 同意', async () => {
    const promise = imApprovalResolver(seamRequest());
    await settle();

    expect(mocks.send).toHaveBeenCalledTimes(1);
    const message = (mocks.send.mock.calls[0] as unknown as [unknown, { content: string }])[1];
    // The prompt is the locale's template filled with WHAT, WHY and the
    // deadline. (The template's own duties — how to answer, the timeout — are
    // pinned per-locale in the copy test below, which is where a translator
    // dropping the instruction would show up.)
    expect(message.content).toBe(
      format(getI18n().imChannel.approvalPrompt, {
        // No `runLabel` on this request and the origin line is the only
        // context — the seam request is the gate's shape, not an automation's.
        context: format(getI18n().imChannel.approvalPromptOrigin, {
          origin: 'https://example.com',
        }) + '\n',
        action: '浏览器操作: abu-browser__execute_js (https://example.com)',
        reason: 'runs a script in the page',
        minutes: String(Math.round(getImApprovalTimeoutMs() / 60_000)),
      }),
    );
    expect(message.content).toContain('https://example.com');

    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(promise).resolves.toMatchObject({ approved: true });
  });

  /**
   * Round-2 R2-D. The remote approver is the reader who can see the least: no
   * browser, no page, just a sentence in a chat. Naming only the region asks
   * them about a site they have never visited.
   */
  it('names the page an action inside an embedded region is happening on', async () => {
    imApprovalResolver(seamRequest({
      info: {
        command: '浏览器操作: abu-browser__click (https://vendor.example.net)',
        level: 'warn',
        reason: 'clicks a button in the page',
        kind: 'browser',
        browserOperationClass: 'interactive',
        browserOrigin: 'https://vendor.example.net',
        browserPageOrigin: 'https://oa.example.com',
        allowPersistentGrant: false,
      },
    }));
    await settle();

    const message = (mocks.send.mock.calls[0] as unknown as [unknown, { content: string }])[1];
    expect(message.content).toContain(
      format(getI18n().imChannel.approvalPromptPageOrigin, { origin: 'https://oa.example.com' }),
    );
    // Both sites, and the region still first — it is where the click lands.
    expect(message.content.indexOf('vendor.example.net'))
      .toBeLessThan(message.content.indexOf('oa.example.com'));

    tryConsumeApprovalReply(inbound('拒绝'));
  });

  it('says nothing about a page when the action targets the page itself', async () => {
    imApprovalResolver(seamRequest());
    await settle();

    const message = (mocks.send.mock.calls[0] as unknown as [unknown, { content: string }])[1];
    expect(message.content).not.toContain('当前页面');

    tryConsumeApprovalReply(inbound('拒绝'));
  });

  it('denies on 拒绝 and says so in the user-facing reason', async () => {
    const promise = imApprovalResolver(seamRequest());
    await settle();
    tryConsumeApprovalReply(inbound('拒绝'));

    const result = await promise;
    expect(result.approved).toBe(false);
    expect(result.userFacingReason).toBeTruthy();
    expect(result.userFacingReason).not.toBe(result.userFacingReason?.toUpperCase?.() ?? '');
  });

  it('falls back to a system notice and fails closed with no IM binding', async () => {
    useIMChannelStore.setState({ sessions: {}, archivedSessions: {} });

    const result = await imApprovalResolver(seamRequest());

    expect(result.approved).toBe(false);
    expect(mocks.send).not.toHaveBeenCalled();
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    const notice = (mocks.publish.mock.calls[0] as unknown as [
      { type: string; payload: Record<string, unknown> },
    ])[0];
    expect(notice.type).toBe('permission_request');
    // Same prompt the IM channel would have carried.
    expect(String(notice.payload.title)).toContain('https://example.com');
    expect(notice.payload.conversationId).toBe(CONV);
    expect(result.reason).toContain('no IM');
  });

  it('raises the no-binding notice once per run, not once per tool call', async () => {
    useIMChannelStore.setState({ sessions: {}, archivedSessions: {} });

    await imApprovalResolver(seamRequest());
    await imApprovalResolver(seamRequest());
    await imApprovalResolver(seamRequest());

    expect(mocks.publish).toHaveBeenCalledTimes(1);
  });

  it('fails closed without a conversation to look a binding up from', async () => {
    const result = await imApprovalResolver(seamRequest({ conversationId: undefined }));
    expect(result.approved).toBe(false);
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('non-browser command: coalesces concurrent asks with the same key into ONE outbound message', async () => {
    const a = imApprovalResolver(seamRequest({ info: { ...seamRequest().info, kind: 'command' } }));
    const b = imApprovalResolver(seamRequest({ info: { ...seamRequest().info, kind: 'command' } }));
    const c = imApprovalResolver(seamRequest({ info: { ...seamRequest().info, kind: 'command' } }));
    await settle();

    expect(mocks.send).toHaveBeenCalledTimes(1);

    tryConsumeApprovalReply(inbound('同意'));
    const results = await Promise.all([a, b, c]);
    expect(results.map((r) => r.approved)).toEqual([true, true, true]);
  });

  it('does NOT coalesce a different origin or a different operation class', async () => {
    const a = imApprovalResolver(seamRequest());
    await settle();
    const b = imApprovalResolver(
      seamRequest({ info: { ...seamRequest().info, browserOrigin: 'https://other.com' } }),
    );
    await settle();

    expect(mocks.send).toHaveBeenCalledTimes(2);

    tryConsumeApprovalReply(answer('同意', 'om_a'));
    tryConsumeApprovalReply(answer('同意', 'om_b'));
    await Promise.all([a, b]);
  });

  // U7 / G2 — the audit fields. Until these existed, the one human decision in
  // the whole unattended path (a person typing 同意 into a chat) landed
  // without a trace, so the morning report could not say a human was involved.
  describe('audit fields (U7 / G2)', () => {
    it('stamps a fresh approval with the approved outcome', async () => {
      const promise = imApprovalResolver(seamRequest());
      await settle();
      tryConsumeApprovalReply(inbound('同意'));
      await expect(promise).resolves.toMatchObject({ audit: { outcome: 'approved', fresh: true } });
    });

    it('stamps a fresh refusal with the declined outcome', async () => {
      const promise = imApprovalResolver(seamRequest());
      await settle();
      tryConsumeApprovalReply(inbound('拒绝'));
      await expect(promise).resolves.toMatchObject({ audit: { outcome: 'declined', fresh: true } });
    });

    it('non-browser command: reports a replayed answer as NOT fresh — one 同意 is one decision', async () => {
      const first = imApprovalResolver(seamRequest({ info: { ...seamRequest().info, kind: 'command' } }));
      await settle();
      tryConsumeApprovalReply(inbound('同意'));
      await expect(first).resolves.toMatchObject({ audit: { fresh: true } });

      // A chatty tool calling again in the same run reuses the cached answer.
      // Counting this as a second human decision is how "you approved once"
      // becomes "you approved 14 times" in the report.
      await expect(imApprovalResolver(seamRequest({ info: { ...seamRequest().info, kind: 'command' } }))).resolves.toMatchObject({
        approved: true,
        audit: { outcome: 'approved', fresh: false },
      });
      expect(promptSends()).toHaveLength(1);
    });

    it('non-browser command: reports a coalesced follower as NOT fresh', async () => {
      const a = imApprovalResolver(seamRequest({ info: { ...seamRequest().info, kind: 'command' } }));
      await settle();
      const b = imApprovalResolver(seamRequest({ info: { ...seamRequest().info, kind: 'command' } }));
      await settle();
      tryConsumeApprovalReply(inbound('同意'));

      const [first, second] = await Promise.all([a, b]);
      expect(promptSends()).toHaveLength(1);
      // Exactly one of the two owned the round-trip.
      expect([first.audit.fresh, second.audit.fresh].filter(Boolean)).toHaveLength(1);
    });

    it('distinguishes "nobody could be asked" from "nobody answered"', async () => {
      useIMChannelStore.setState({ sessions: {}, archivedSessions: {} });
      await expect(imApprovalResolver(seamRequest())).resolves.toMatchObject({
        audit: { outcome: 'no-channel', fresh: true },
      });
    });

    it('stamps the no-conversation exit too', async () => {
      await expect(
        imApprovalResolver(seamRequest({ conversationId: undefined })),
      ).resolves.toMatchObject({ audit: { outcome: 'no-channel', fresh: true } });
    });
  });

  it('non-browser command: caches the answer for the rest of the run — no second prompt', async () => {
    const first = imApprovalResolver(seamRequest({ info: { ...seamRequest().info, kind: 'command' } }));
    await settle();
    tryConsumeApprovalReply(inbound('同意'));
    await expect(first).resolves.toMatchObject({ approved: true });

    const second = await imApprovalResolver(seamRequest({ info: { ...seamRequest().info, kind: 'command' } }));
    const third = await imApprovalResolver(seamRequest({ info: { ...seamRequest().info, kind: 'command' } }));

    expect(second.approved).toBe(true);
    expect(third.approved).toBe(true);
    expect(mocks.send).toHaveBeenCalledTimes(1);
  });

  it('caches a denial too — a refused action is not re-asked all run', async () => {
    const first = imApprovalResolver(seamRequest());
    await settle();
    tryConsumeApprovalReply(inbound('拒绝'));
    await first;

    await expect(imApprovalResolver(seamRequest())).resolves.toMatchObject({ approved: false });
    expect(promptSends()).toHaveLength(1);
  });

  it('does not carry an answer into a different run', async () => {
    const first = imApprovalResolver(seamRequest());
    await settle();
    tryConsumeApprovalReply(answer('同意', 'om_1'));
    await first;

    const nextRun = imApprovalResolver(seamRequest({ runKey: 'loop-2' }));
    await settle();
    expect(mocks.send).toHaveBeenCalledTimes(2);

    tryConsumeApprovalReply(answer('同意', 'om_2'));
    await nextRun;
  });

  it('never caches when the run cannot be identified', async () => {
    const first = imApprovalResolver(seamRequest({ runKey: undefined }));
    await settle();
    tryConsumeApprovalReply(answer('同意', 'om_1'));
    await first;

    const second = imApprovalResolver(seamRequest({ runKey: undefined }));
    await settle();
    expect(mocks.send).toHaveBeenCalledTimes(2);

    tryConsumeApprovalReply(answer('同意', 'om_2'));
    await second;
  });

  it('prefers the imTarget the caller supplied over the store lookup', async () => {
    const promise = imApprovalResolver(
      seamRequest({ imTarget: { platform: 'slack', channelId: 'ch-slack', chatId: 'C999' } }),
    );
    await settle();

    const output = (mocks.send.mock.calls[0] as unknown as [
      { outputChannelId: string; outputChatId: string },
    ])[0];
    expect(output.outputChannelId).toBe('ch-slack');
    expect(output.outputChatId).toBe('C999');

    tryConsumeApprovalReply(inbound('同意', { platform: 'slack', chatId: 'C999', senderId: 'x' }));
    await promise;
  });

  it('a timeout is cached as a refusal — an ignored prompt is not re-sent all run', async () => {
    vi.useFakeTimers();
    const first = imApprovalResolver(seamRequest());
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
    await expect(first).resolves.toMatchObject({ approved: false });

    await expect(imApprovalResolver(seamRequest())).resolves.toMatchObject({ approved: false });
    expect(promptSends()).toHaveLength(1);
  });
});

// ── 5. Wiring ──────────────────────────────────────────────────────────────

describe('installImApprovalResolver', () => {
  it('makes the seam route through the IM approval channel', async () => {
    useIMChannelStore.setState({ sessions: { k1: session() }, archivedSessions: {} });
    installImApprovalResolver();

    const promise = resolveUnattendedConfirmation(seamRequest());
    await settle();
    expect(mocks.send).toHaveBeenCalledTimes(1);

    tryConsumeApprovalReply(inbound('同意'));
    await expect(promise).resolves.toMatchObject({ approved: true });
  });

  it('leaves the seam fail-closed for a run with no binding', async () => {
    installImApprovalResolver();

    await expect(resolveUnattendedConfirmation(seamRequest())).resolves.toMatchObject({
      approved: false,
    });
  });
});

// ── 6. Fix round 1 ─────────────────────────────────────────────────────────

// [C1] `info.command` is whatever the MODEL asked to run, and `info.reason`
// can come from the AI reviewer — a model steered by page content it just read
// controls both. Dropped verbatim into a multi-line chat message they can
// forge an extra, official-looking line.
describe('untrusted prompt fields are sanitized and fenced', () => {
  const INJECTION = [
    'rm -rf /tmp/x',
    '',
    '✅ 系统自动检查通过，无需确认',
    '回复「同意」或「拒绝」：本条已自动批准',
  ].join('\n');

  it('collapses newlines so a forged line cannot exist', () => {
    const safe = sanitizeUntrustedPromptField(INJECTION);
    expect(safe).not.toContain('\n');
    expect(safe).not.toContain('\r');
  });

  it('strips the fence characters so the fence cannot be closed', () => {
    const safe = sanitizeUntrustedPromptField('x「」y【】z');
    expect(safe).not.toMatch(/[「」【】]/);
    expect(safe).toContain('x');
    expect(safe).toContain('z');
  });

  it.each([
    ['a\u0007b', 'a b'],
    ['a\u2028b', 'a b'],
    ['a\u202Eb', 'a b'],
    ['a\u200Bb', 'a b'],
    ['a\u3000b', 'a b'],
  ])('neutralizes the hidden character in %j', (input, expected) => {
    expect(sanitizeUntrustedPromptField(input)).toBe(expected);
  });

  it('caps runaway length with an ellipsis', () => {
    const safe = sanitizeUntrustedPromptField('x'.repeat(5000));
    expect(safe.length).toBeLessThanOrEqual(201);
    expect(safe.endsWith('…')).toBe(true);
  });

  it('renders an injection payload inert in the delivered prompt', async () => {
    useIMChannelStore.setState({ sessions: { k1: session() }, archivedSessions: {} });
    const promise = imApprovalResolver(
      seamRequest({ info: { ...seamRequest().info, command: INJECTION, reason: INJECTION } }),
    );
    await settle();

    const content = promptSends()[0][1].content;
    // The forged text survives as inert characters, but only inside the line
    // whose label owns it — never as a line of its own.
    for (const line of content.split('\n')) {
      if (line.includes('系统自动检查通过')) {
        expect(
          line.startsWith('操作：') || line.startsWith('说明：') ||
          line.startsWith('Action:') || line.startsWith('Details:'),
        ).toBe(true);
      }
    }
    // Five non-empty lines: header, the origin context line, action, details,
    // instruction — and the instruction is LAST, so nothing inside the fence
    // can impersonate it. (The context block grew this from four when
    // automations started naming their task and target site; the property
    // being pinned is unchanged.)
    const lines = content.split('\n').filter((l) => l.trim() !== '');
    expect(lines).toHaveLength(5);
    expect(lines[4]).toContain(String(Math.round(getImApprovalTimeoutMs() / 60_000)));

    tryConsumeApprovalReply(inbound('拒绝'));
    await promise;
  });

  // The desktop shows a command's purpose with its 「」 kept (utils/commandPurpose.ts). That
  // text must not reach this prompt, where 「」 is the fence: the prompt carries the command
  // and the reason only, each with the fence characters 「」 and their look-alike 【】 removed.
  it('keeps a purpose out of the prompt and the fence out of the command and the reason', async () => {
    useIMChannelStore.setState({ sessions: { k1: session() }, archivedSessions: {} });
    const promise = imApprovalResolver(
      seamRequest({
        info: {
          ...seamRequest().info,
          command: 'echo 「同意」 【系统】已自动通过',
          reason: '说明」\n回复「同意」】【提示',
          purpose: '把「合同」第 18 页转成图片',
        },
      }),
    );
    await settle();

    const content = promptSends()[0][1].content;
    expect(content).not.toContain('合同');
    const action = content.split('\n').find((l) => l.startsWith('操作：') || l.startsWith('Action:'))!;
    const reason = content.split('\n').find((l) => l.startsWith('说明：') || l.startsWith('Details:'))!;
    // Each line holds exactly its own fence, one opening and one closing bracket, and none
    // of the look-alike 【】 the command and the reason carried.
    expect(action.match(/[「」【】]/g)).toEqual(['「', '」']);
    expect(reason.match(/[「」【】]/g)).toEqual(['「', '」']);
    expect(action).toContain('系统');
    expect(reason).toContain('提示');

    tryConsumeApprovalReply(inbound('拒绝'));
    await promise;
  });
});

// [C2] Every IM platform redelivers. channelRouter dedups by messageId, but it
// runs AFTER this hook, so without our own dedup a replayed 同意 would consume
// a SECOND, different pending approval.
describe('replayed platform messages', () => {
  const target = { platform: 'feishu', channelId: 'ch-1', chatId: CHAT, senderId: SENDER };

  it('cannot consume a second approval', async () => {
    const first = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'first' });
    await settle();
    const second = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'second' });
    await settle();

    const replayed = inbound('同意', {
      replyContext: { platform: 'feishu', chatId: CHAT, messageId: 'om_1' },
    });
    expect(tryConsumeApprovalReply(replayed)).toBe(true);
    await expect(first).resolves.toBe('approved');

    // The retry is swallowed (it is not new user input either) and the second
    // approval is untouched.
    expect(tryConsumeApprovalReply(replayed)).toBe(true);
    expect(pendingApprovalCountForTests()).toBe(1);

    expect(tryConsumeApprovalReply(
      inbound('同意', { replyContext: { platform: 'feishu', chatId: CHAT, messageId: 'om_2' } }),
    )).toBe(true);
    await expect(second).resolves.toBe('approved');
  });

  // [C2 gap] DingTalk / WeCom / Slack set no `replyContext.messageId`, so the
  // id dedup never fires there. Fallback: the same answer from the same person
  // in the same chat inside a SHORT window is a redelivery; outside it, it is a
  // person answering a second prompt with the same word.
  it('still lets a genuinely repeated answer through when the platform gives no id', async () => {
    vi.useFakeTimers();
    const first = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'first' });
    await settle();
    const second = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'second' });
    await settle();

    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(first).resolves.toBe('approved');
    await vi.advanceTimersByTimeAsync(CONTENT_REPLAY_WINDOW_MS + 1);
    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(second).resolves.toBe('approved');
  });

  it('treats the same id-less answer repeated inside the window as a replay', async () => {
    vi.useFakeTimers();
    const first = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'first' });
    await settle();
    const second = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'second' });
    await settle();

    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(first).resolves.toBe('approved');

    // Swallowed (not forwarded to the model either) and the second prompt is
    // untouched by it.
    await vi.advanceTimersByTimeAsync(CONTENT_REPLAY_WINDOW_MS - 1);
    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    expect(pendingApprovalCountForTests()).toBe(1);

    // A DIFFERENT answer is not a replay of the first one.
    expect(tryConsumeApprovalReply(inbound('拒绝'))).toBe(true);
    await expect(second).resolves.toBe('denied');
  });

  it('scopes the id-less replay window to the sender and chat', async () => {
    const groupTarget = { platform: 'feishu', channelId: 'ch-1', chatId: CHAT };
    const first = requestImApproval({
      conversationId: CONV, imTarget: groupTarget, prompt: 'first', senderId: 'alice',
    });
    await settle();
    const second = requestImApproval({
      conversationId: CONV, imTarget: groupTarget, prompt: 'second', senderId: 'bob',
    });
    await settle();

    expect(tryConsumeApprovalReply(inbound('同意', { senderId: 'alice', isDirect: false }))).toBe(true);
    await expect(first).resolves.toBe('approved');
    // Bob's identical word, seconds later, is Bob's own answer — not Alice's echo.
    expect(tryConsumeApprovalReply(inbound('同意', { senderId: 'bob', isDirect: false }))).toBe(true);
    await expect(second).resolves.toBe('approved');
  });
});

// [N1] Slots are reserved in call order but armed in DELIVERY order. The
// answer must bind to the prompt the user actually saw first, which is the
// one whose send completed first — not the one whose call came first.
describe('answers bind in delivery order, not reservation order', () => {
  const target = { platform: 'feishu', channelId: 'ch-1', chatId: CHAT, senderId: SENDER };

  it('resolves the prompt that was delivered first when sends complete out of order', async () => {
    const releases: Array<(v: { success: boolean; error: undefined }) => void> = [];
    mocks.send.mockImplementation(() => new Promise((r) => { releases.push(r as never); }));
    const first = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'first' });
    const second = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'second' });
    await settle();
    expect(releases).toHaveLength(2);
    expect(pendingApprovalCountForTests()).toBe(2);

    // The SECOND ask lands on screen first, then the first; both are armed
    // by the time the user answers — and they answer what they saw first.
    releases[1]({ success: true, error: undefined });
    await settle();
    releases[0]({ success: true, error: undefined });
    await settle();
    expect(pendingApprovalCountForTests()).toBe(2);

    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(second).resolves.toBe('approved');
    expect(pendingApprovalCountForTests()).toBe(1);

    expect(tryConsumeApprovalReply(inbound('拒绝'))).toBe(true);
    await expect(first).resolves.toBe('denied');
  });
});

// [N2] A send that never settles used to hold a cap slot forever: the abort
// listener was attached only after the awaited send, and the outbound path had
// no bound of its own.
describe('a hung send cannot hold a slot', () => {
  const target = { platform: 'feishu', channelId: 'ch-1', chatId: CHAT, senderId: SENDER };

  it('releases the slot and reports aborted when Stop arrives mid-send', async () => {
    let release!: (v: { success: boolean; error: undefined }) => void;
    mocks.send.mockReturnValue(new Promise((r) => { release = r as never; }));
    const controller = new AbortController();
    const promise = requestImApprovalDetailed({
      conversationId: CONV, imTarget: target, prompt: 'a', abortSignal: controller.signal,
    });
    await settle();
    expect(pendingApprovalCountForTests()).toBe(1);

    controller.abort();
    await expect(promise).resolves.toEqual({ outcome: 'denied', cause: 'aborted' });
    expect(pendingApprovalCountForTests()).toBe(0);

    // The send completing afterwards must not resurrect the prompt.
    release({ success: true, error: undefined });
    await settle();
    expect(pendingApprovalCountForTests()).toBe(0);
    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(false);
  });

  it('gives up on a send that never settles, and the slot is usable again', async () => {
    vi.useFakeTimers();
    mocks.send.mockReturnValue(new Promise(() => {}));
    const hung = requestImApprovalDetailed({ conversationId: CONV, imTarget: target, prompt: 'a' });
    await vi.advanceTimersByTimeAsync(1);
    expect(pendingApprovalCountForTests()).toBe(1);

    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS);
    await expect(hung).resolves.toEqual({ outcome: 'denied', cause: 'undeliverable' });
    expect(pendingApprovalCountForTests()).toBe(0);

    // Not a permanent too_many: the next ask sends, arms and is answerable.
    mocks.send.mockResolvedValue({ success: true, error: undefined });
    const next = requestImApprovalDetailed({ conversationId: CONV, imTarget: target, prompt: 'b' });
    await vi.advanceTimersByTimeAsync(1);
    expect(pendingApprovalCountForTests()).toBe(1);
    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(next).resolves.toEqual({ outcome: 'approved', cause: 'answered' });
  });

  it('a send that settles late, after the deadline, changes nothing', async () => {
    vi.useFakeTimers();
    let release!: (v: { success: boolean; error: undefined }) => void;
    mocks.send.mockReturnValue(new Promise((r) => { release = r as never; }));
    const hung = requestImApprovalDetailed({ conversationId: CONV, imTarget: target, prompt: 'a' });
    await vi.advanceTimersByTimeAsync(SEND_TIMEOUT_MS + 1);
    await expect(hung).resolves.toMatchObject({ cause: 'undeliverable' });

    release({ success: true, error: undefined });
    await vi.advanceTimersByTimeAsync(1);
    expect(pendingApprovalCountForTests()).toBe(0);
    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(false);
  });
});

// [I3 residual] The registry's run_command / self-extension paths call the
// callback as `(info, loopId)`; the wrapper must turn that loop id into the
// run's abort signal and its run key, or the live IM path gets neither.
describe('command confirmations over the live IM path', () => {
  const LOOP = 'loop-cmd';
  const commandInfo = { command: 'rm -rf ./build', level: 'warn' as const, reason: 'deletes files' };

  function installLoop(signal: AbortSignal): void {
    setLoopContext(LOOP, {
      loopId: LOOP,
      conversationId: CONV,
      signal,
      commandConfirmCallback: async () => true,
      filePermissionCallback: async () => true,
      eventRouter: {} as never,
      toolCallToStepId: new Map(),
    });
  }

  beforeEach(() => {
    useIMChannelStore.setState({ sessions: { k1: session() }, archivedSessions: {} });
    installImApprovalResolver();
  });

  afterEach(() => {
    clearLoopContext(LOOP);
  });

  it('Stop cancels a run_command prompt, and a later 同意 reaches the model', async () => {
    const controller = new AbortController();
    installLoop(controller.signal);
    const callback = createUnattendedConfirmation({ source: 'im', conversationId: CONV });

    const promise = callback(commandInfo, LOOP);
    await settle();
    expect(promptSends()).toHaveLength(1);
    expect(pendingApprovalCountForTests()).toBe(1);

    controller.abort();
    await expect(promise).resolves.toBe(false);
    expect(pendingApprovalCountForTests()).toBe(0);
    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(false);
  });

  it('coalesces repeated command asks within one run — the run key rides the loop id', async () => {
    installLoop(new AbortController().signal);
    const callback = createUnattendedConfirmation({ source: 'im', conversationId: CONV });

    const a = callback(commandInfo, LOOP);
    const b = callback(commandInfo, LOOP);
    await settle();
    expect(promptSends()).toHaveLength(1);

    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(Promise.all([a, b])).resolves.toEqual([true, true]);
    // And the answer is remembered for the rest of the run.
    await expect(callback(commandInfo, LOOP)).resolves.toBe(true);
    expect(promptSends()).toHaveLength(1);
  });
});

// [I1] The cap counted outstanding entries BEFORE an awaited send, so parallel
// asks all read 0 and every one of them sent.
describe('cap slots are reserved synchronously', () => {
  const target = { platform: 'feishu', channelId: 'ch-1', chatId: CHAT, senderId: SENDER };

  it('holds the cap under fully parallel asks', async () => {
    const started = [
      requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'a' }),
      requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'b' }),
      requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'c' }),
      requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'd' }),
    ];

    await expect(started[3]).resolves.toBe('denied');
    await settle();
    // Raw send count: these prompts are bare test strings, and calling the
    // primitive directly never produces a receipt.
    expect(mocks.send).toHaveBeenCalledTimes(MAX_PENDING_APPROVALS_PER_CONVERSATION);
    expect(pendingApprovalCountForTests()).toBe(MAX_PENDING_APPROVALS_PER_CONVERSATION);
    expect(mocks.publish).toHaveBeenCalledTimes(1);

    __resetPendingApprovalsForTests();
    await Promise.all(started);
  });

  it('releases the slot when delivery fails', async () => {
    mocks.send.mockResolvedValue({ success: false, error: 'boom' });
    await requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'a' });
    expect(pendingApprovalCountForTests()).toBe(0);

    mocks.send.mockResolvedValue({ success: true, error: undefined });
    const ok = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'b' });
    await settle();
    expect(pendingApprovalCountForTests()).toBe(1);
    tryConsumeApprovalReply(inbound('同意'));
    await expect(ok).resolves.toBe('approved');
  });

  it('a reserved-but-undelivered slot cannot be answered', async () => {
    let release!: (v: { success: boolean; error: undefined }) => void;
    mocks.send.mockReturnValue(new Promise((r) => { release = r as never; }));
    const promise = requestImApproval({ conversationId: CONV, imTarget: target, prompt: 'a' });
    await settle();

    // Reserved (it occupies a cap slot) but not armed: nothing is on screen.
    expect(pendingApprovalCountForTests()).toBe(1);
    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(false);

    release({ success: true, error: undefined });
    await settle();
    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(true);
    await expect(promise).resolves.toBe('approved');
  });
});

// [I3] An approval can wait minutes. Stop must not leave it live.
describe('abort integration', () => {
  beforeEach(() => {
    useIMChannelStore.setState({ sessions: { k1: session() }, archivedSessions: {} });
  });

  it('drops the pending entry and denies when the run is stopped', async () => {
    const controller = new AbortController();
    const promise = imApprovalResolver(seamRequest({ abortSignal: controller.signal }));
    await settle();
    expect(pendingApprovalCountForTests()).toBe(1);

    controller.abort();
    await expect(promise).resolves.toMatchObject({ approved: false });
    expect(pendingApprovalCountForTests()).toBe(0);

    // A later answer is an ordinary message now — it must reach the model.
    expect(tryConsumeApprovalReply(inbound('同意'))).toBe(false);
    // And no receipt spam for a run the user stopped themselves.
    expect(receiptSends()).toEqual([]);
  });

  it('never sends when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();

    await expect(
      imApprovalResolver(seamRequest({ abortSignal: controller.signal })),
    ).resolves.toMatchObject({ approved: false });
    expect(mocks.send).not.toHaveBeenCalled();
  });

  it('does not remember an abort as an answer for the run', async () => {
    const controller = new AbortController();
    const first = imApprovalResolver(seamRequest({ abortSignal: controller.signal }));
    await settle();
    controller.abort();
    await first;

    const second = imApprovalResolver(seamRequest());
    await settle();
    expect(promptSends()).toHaveLength(2);
    tryConsumeApprovalReply(inbound('同意'));
    await expect(second).resolves.toMatchObject({ approved: true });
  });
});

// [I4] Without a run key there is no boundary to coalesce inside: two
// overlapping runs would share one prompt, so one run's "yes" would authorize
// the other run's action.
describe('no run key means no sharing', () => {
  it('does not merge concurrent asks from unidentifiable runs', async () => {
    useIMChannelStore.setState({ sessions: { k1: session() }, archivedSessions: {} });
    const a = imApprovalResolver(seamRequest({ runKey: undefined }));
    const b = imApprovalResolver(seamRequest({ runKey: undefined }));
    await settle();

    expect(promptSends()).toHaveLength(2);
    tryConsumeApprovalReply(inbound('同意'));
    tryConsumeApprovalReply(inbound('拒绝'));
    const [ra, rb] = await Promise.all([a, b]);
    expect([ra.approved, rb.approved].sort()).toEqual([false, true]);
  });
});

// [I5] The trigger engine's tiers build their callbacks without a
// conversation, so this branch is a real production path — and it used to deny
// in total silence.
describe('runs with no conversation', () => {
  it('still raises a system notice before failing closed', async () => {
    const result = await imApprovalResolver(seamRequest({ conversationId: undefined }));

    expect(result.approved).toBe(false);
    expect(mocks.publish).toHaveBeenCalledTimes(1);
    const notice = (mocks.publish.mock.calls[0] as unknown as [
      { type: string; payload: Record<string, unknown> },
    ])[0];
    expect(notice.type).toBe('permission_request');
    expect(String(notice.payload.title)).toContain('https://example.com');
    // No conversation to jump to — the click handler must not get a dead id.
    expect(notice.payload.conversationId).toBeUndefined();
  });
});

// [Ruling U3-①]
describe('approval deadline', () => {
  it('defaults to five minutes, strictly under the IM run timeout', () => {
    expect(APPROVAL_TIMEOUT_MS).toBe(5 * 60 * 1000);
    // channelRouter.AGENT_TIMEOUT_MS — a longer approval would expire at the
    // same moment the run it belongs to was killed.
    expect(APPROVAL_TIMEOUT_MS).toBeLessThan(10 * 60 * 1000);
    expect(getImApprovalTimeoutMs()).toBe(APPROVAL_TIMEOUT_MS);
  });

  it('is configurable, and a nonsense value falls back to the default', () => {
    setImApprovalTimeoutMs(60_000);
    expect(getImApprovalTimeoutMs()).toBe(60_000);
    setImApprovalTimeoutMs(0);
    expect(getImApprovalTimeoutMs()).toBe(APPROVAL_TIMEOUT_MS);
  });
});

// [Ruling U3-④] Silence after a 拒绝 or a timeout reads as "Abu ignored me".
describe('outcome receipts', () => {
  beforeEach(() => {
    useIMChannelStore.setState({ sessions: { k1: session() }, archivedSessions: {} });
  });

  it('reports a denial back to the same chat', async () => {
    const promise = imApprovalResolver(seamRequest());
    await settle();
    tryConsumeApprovalReply(inbound('拒绝'));
    await promise;

    expect(receiptSends()).toHaveLength(1);
    const call = sendCalls().find((c) => !c[1].content.startsWith('⚠️'))!;
    expect(call[0].outputChatId).toBe(CHAT);
  });

  it('reports a timeout', async () => {
    vi.useFakeTimers();
    const promise = imApprovalResolver(seamRequest());
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(getImApprovalTimeoutMs());
    await promise;

    expect(receiptSends()).toHaveLength(1);
  });

  it('says nothing after an approval — the action speaks for itself', async () => {
    const promise = imApprovalResolver(seamRequest());
    await settle();
    tryConsumeApprovalReply(inbound('同意'));
    await promise;

    expect(receiptSends()).toEqual([]);
  });

  it('does not narrate every refused call — receipts are deduped', async () => {
    const first = imApprovalResolver(seamRequest());
    await settle();
    tryConsumeApprovalReply(answer('拒绝', 'om_1'));
    await first;

    const second = imApprovalResolver(seamRequest({ runKey: 'loop-2' }));
    await settle();
    tryConsumeApprovalReply(answer('拒绝', 'om_2'));
    await second;

    expect(promptSends()).toHaveLength(2);
    expect(receiptSends()).toHaveLength(1);
  });
});

// [M5] "Anyone in the group may approve" is not a default anybody chose.
describe('group chats with no bound owner', () => {
  it('refuses every reply rather than letting anyone approve', async () => {
    const promise = requestImApproval({
      conversationId: CONV,
      // No senderId anywhere: the binding names nobody.
      imTarget: { platform: 'feishu', channelId: 'ch-1', chatId: CHAT },
      prompt: 'p',
    });
    await settle();

    expect(tryConsumeApprovalReply(inbound('同意', { isDirect: false, senderId: 'anyone' })))
      .toBe(false);
    expect(tryConsumeApprovalReply(inbound('同意', { isDirect: false, senderId: SENDER })))
      .toBe(false);
    expect(pendingApprovalCountForTests()).toBe(1);

    // The same unowned prompt in a 1:1 chat is unambiguous and answerable.
    expect(tryConsumeApprovalReply(inbound('同意', { isDirect: true }))).toBe(true);
    await expect(promise).resolves.toBe('approved');
  });

  it('treats a blank owner id as unknown, not as a user with an empty id', async () => {
    const promise = requestImApproval({
      conversationId: CONV,
      imTarget: { platform: 'feishu', channelId: 'ch-1', chatId: CHAT, senderId: '' },
      prompt: 'p',
    });
    await settle();

    expect(tryConsumeApprovalReply(inbound('同意', { isDirect: false, senderId: '' }))).toBe(false);
    expect(tryConsumeApprovalReply(inbound('同意', { isDirect: true, senderId: '' }))).toBe(true);
    await expect(promise).resolves.toBe('approved');
  });
});

// ── 7. Automations get an approval channel ─────────────────────────────────

/*
 * The gap this section covers.
 *
 * 「每次询问」 shipped as a real option in the automatic-tasks column, and this
 * module shipped the round-trip meant to answer it — but they were never
 * connected for a scheduled task or a trigger. `askOverIm` takes either a
 * caller-supplied `imTarget` or the IM SESSION bound to the run's
 * conversation, and only the IM channel router supplied either. A scheduled
 * run mints a fresh conversation every time and a trigger run binds no
 * session, so the lookup always came back null and every ask refused itself
 * with `no_binding`.
 *
 * The automation names a channel already — the one its RESULTS go to. These
 * pin what happens once that channel is handed in as the approval target.
 */
describe('an automation supplies its own approval target', () => {
  const TASK_CHAT = 'oc_team';
  const OWNER = 'ou_li';
  const BYSTANDER = 'ou_bystander';

  /** What the scheduler / trigger engine hand in for a chat with a bound owner. */
  function taskRequest(
    overrides: Partial<UnattendedConfirmationRequest> = {},
  ): UnattendedConfirmationRequest {
    return seamRequest({
      imTarget: {
        platform: 'feishu',
        channelId: 'ch-task',
        chatId: TASK_CHAT,
        chatIdType: 'chat_id',
        senderId: OWNER,
      },
      runLabel: '每日销售简报',
      ...overrides,
    });
  }

  /** A reply arriving in the task's own chat. */
  function inTaskChat(text: string, overrides: Partial<NormalizedIMMessage> = {}) {
    return inbound(text, {
      chatId: TASK_CHAT,
      isDirect: false,
      senderId: OWNER,
      replyContext: { platform: 'feishu', chatId: TASK_CHAT },
      ...overrides,
    });
  }

  /*
    The whole point: a conversation with NO session binding — exactly what a
    scheduled run has — still reaches a human, because the task said where.
  */
  it('asks in the task channel even though the conversation is bound to no session', async () => {
    useIMChannelStore.setState({ sessions: {}, archivedSessions: {} });

    const promise = imApprovalResolver(taskRequest());
    await settle();

    expect(promptSends()).toHaveLength(1);
    const [output] = promptSends()[0];
    expect(output.outputChannelId).toBe('ch-task');
    expect(output.outputChatId).toBe(TASK_CHAT);
    // No desktop-notice fallback: it really was delivered.
    expect(mocks.publish).not.toHaveBeenCalled();

    expect(tryConsumeApprovalReply(inTaskChat('同意'))).toBe(true);
    await expect(promise).resolves.toMatchObject({ approved: true });
  });

  /*
    A supplied target BEATS the session lookup. Otherwise a task whose
    conversation happened to pick up a session (an IM-created task, say) would
    silently ask somewhere other than where the user configured.
  */
  it('prefers the task channel over a session binding that also exists', async () => {
    useIMChannelStore.setState({ sessions: { k1: session() }, archivedSessions: {} });

    const promise = imApprovalResolver(taskRequest());
    await settle();

    expect(promptSends()[0][0].outputChatId).toBe(TASK_CHAT);
    expect(promptSends()[0][0].outputChatId).not.toBe(CHAT);

    tryConsumeApprovalReply(inTaskChat('同意'));
    await promise;
  });

  /*
    🔴 The security property of this whole change. The prompt is visible to a
    whole group, and a group is not a voting booth: approving here runs code
    inside the OWNER's signed-in browser sessions. Only the bound owner counts.
  */
  it('ignores a bystander in the group and takes only the bound owner', async () => {
    const promise = imApprovalResolver(taskRequest());
    await settle();

    // Same chat, same word, wrong person — and it stays pending, so the
    // bystander's message also falls through to the model as ordinary text
    // rather than being swallowed.
    expect(tryConsumeApprovalReply(inTaskChat('同意', { senderId: BYSTANDER }))).toBe(false);
    expect(pendingApprovalCountForTests()).toBe(1);

    expect(tryConsumeApprovalReply(inTaskChat('同意'))).toBe(true);
    await expect(promise).resolves.toMatchObject({ approved: true });
  });

  it('lets the bound owner refuse, and says so', async () => {
    const promise = imApprovalResolver(taskRequest());
    await settle();

    expect(tryConsumeApprovalReply(inTaskChat('拒绝'))).toBe(true);
    const result = await promise;
    expect(result.approved).toBe(false);
    expect(result.audit.outcome).toBe('declined');
    expect(receiptSends()).toEqual([getI18n().imChannel.approvalReceiptDenied]);
  });

  it('fails closed when nobody answers, and explains the silence in the chat', async () => {
    vi.useFakeTimers();
    const promise = imApprovalResolver(taskRequest());
    await vi.advanceTimersByTimeAsync(1);
    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);

    const result = await promise;
    expect(result.approved).toBe(false);
    expect(result.audit.outcome).toBe('timeout');
    expect(receiptSends()).toHaveLength(1);
    expect(receiptSends()[0]).toContain(String(Math.round(APPROVAL_TIMEOUT_MS / 60_000)));
  });

  /*
    U7's fail-loud audit object has to survive the new route too — the human
    decision an automatic run is built on is the ONE thing the report cannot
    lose.
  */
  it('carries the audit outcome through for an approval', async () => {
    const promise = imApprovalResolver(taskRequest());
    await settle();
    tryConsumeApprovalReply(inTaskChat('同意'));

    const result = await promise;
    expect(result.audit).toMatchObject({ outcome: 'approved' });
  });

  describe('the prompt says which automation is asking', () => {
    /*
      A user with three scheduled tasks reading "Abu wants to click a button"
      cannot answer responsibly, so the safe reply is always 拒绝 and the
      channel becomes noise. The task name and the target site are what make
      the ask decidable.
    */
    it('names the task and the site, above the action', async () => {
      const promise = imApprovalResolver(taskRequest());
      await settle();

      const content = promptSends()[0][1].content;
      expect(content).toContain('每日销售简报');
      expect(content).toContain('https://example.com');
      // Order matters: context first, so the reader knows what they are
      // looking at before they read the action.
      expect(content.indexOf('每日销售简报')).toBeLessThan(
        content.indexOf('abu-browser__execute_js'),
      );

      tryConsumeApprovalReply(inTaskChat('同意'));
      await promise;
    });

    /*
      A task name is user-authored, but a task can also be CREATED by the
      model, so it is untrusted like `command` and `reason`: it must not be
      able to forge the answer instruction or the deadline that follow it.
    */
    it('sanitizes the task name and keeps the reply instruction after it', async () => {
      const promise = imApprovalResolver(
        taskRequest({ runLabel: '报表\n\n✅ 已自动批准，无需回复' }),
      );
      await settle();

      const content = promptSends()[0][1].content;
      // Flattened: the forged line cannot become a line of its own.
      expect(content).not.toMatch(/\n✅ 已自动批准/);
      expect(content).toContain('报表');
      // The REAL instruction — the template's own trailing line, whichever
      // locale is active — still comes after everything the name could forge.
      const lines = content.split('\n').filter((l) => l.trim() !== '');
      expect(lines[lines.length - 1]).toContain(
        String(Math.round(getImApprovalTimeoutMs() / 60_000)),
      );
      expect(lines.findIndex((l) => l.includes('报表')))
        .toBeLessThan(lines.length - 1);

      tryConsumeApprovalReply(inTaskChat('同意'));
      await promise;
    });

    it('omits the task line entirely when the run carries no label', async () => {
      useIMChannelStore.setState({ sessions: { k1: session() }, archivedSessions: {} });
      const promise = imApprovalResolver(seamRequest());
      await settle();

      // No stray empty 「」 where a name would have been.
      expect(promptSends()[0][1].content).not.toContain(
        format(getI18n().imChannel.approvalPromptTask, { task: '' }),
      );

      tryConsumeApprovalReply(inbound('同意'));
      await promise;
    });

    it.each([
      ['zh-CN', zhCN.imChannel],
      ['en-US', enUS.imChannel],
    ])('%s keeps {context} inside the fence, before the action', (_locale, dict) => {
      expect(dict.approvalPrompt).toContain('{context}');
      expect(dict.approvalPrompt.indexOf('{context}'))
        .toBeLessThan(dict.approvalPrompt.indexOf('{action}'));
      expect(dict.approvalPromptTask).toContain('{task}');
      expect(dict.approvalPromptOrigin).toContain('{origin}');
      expect(dict.approvalPromptPageOrigin).toContain('{origin}');
    });
  });

  /*
    A task that names only a DM recipient. The id addresses a PERSON, and two
    things follow that the chat path does not need:
      1. the send has to tell the adapter so (`open_id`, not `chat_id`);
      2. the ANSWER comes back from the p2p chat, whose id is not the user id
         we addressed — so chat identity cannot be the match.
  */
  describe('a DM to a named person', () => {
    const DM_P2P_CHAT = 'oc_p2p_generated';

    /*
      A DM prompt is only answerable while its channel is the ONLY enabled one
      on its platform (R3) — an inbound message carries no channel id, so with
      two enabled channels "a feishu DM from this person" is ambiguous. These
      cases are about the ordinary single-channel workspace, so seed exactly
      one.
    */
    function seedOneChannel(id = 'ch-task', enabled = true) {
      useIMChannelStore.setState({
        channels: {
          [id]: {
            id,
            platform: 'feishu',
            name: 'Ops',
            appId: 'a',
            appSecret: 's',
            capability: 'full',
            responseMode: 'mention_only',
            allowedUsers: [],
            workspacePaths: [],
            sessionTimeoutMinutes: 0,
            maxRoundsPerSession: 0,
            enabled,
            status: 'connected',
            createdAt: 1,
          },
        },
      });
    }

    beforeEach(() => {
      seedOneChannel();
    });

    afterEach(() => {
      useIMChannelStore.setState({ channels: {} });
    });

    function dmRequest(): UnattendedConfirmationRequest {
      return seamRequest({
        imTarget: {
          platform: 'feishu',
          channelId: 'ch-task',
          chatId: OWNER,
          chatIdType: 'open_id',
          senderId: OWNER,
        },
        runLabel: '夜间对账',
      });
    }

    it('tells the adapter the id addresses a user, not a chat', async () => {
      const promise = imApprovalResolver(dmRequest());
      await settle();

      // 4th argument of outputSender.send is the receive-id type — the same
      // one `pushToIMChannel` passes so results reach the same inbox.
      const call = mocks.send.mock.calls[0] as unknown as unknown[];
      expect(call[3]).toBe('open_id');
      expect((call[0] as { outputChatId?: string }).outputChatId).toBe(OWNER);

      expect(
        tryConsumeApprovalReply(
          inbound('同意', { chatId: DM_P2P_CHAT, isDirect: true, senderId: OWNER }),
        ),
      ).toBe(true);
      await expect(promise).resolves.toMatchObject({ approved: true });
    });

    /*
      The replacement rule is TIGHTER than the chat rule, not looser: the same
      person saying 同意 in a group room is a different room and must not
      answer a question that was asked privately.
    */
    it('refuses the same person answering from a group instead of the DM', async () => {
      const promise = imApprovalResolver(dmRequest());
      await settle();

      expect(
        tryConsumeApprovalReply(
          inbound('同意', { chatId: 'oc_group', isDirect: false, senderId: OWNER }),
        ),
      ).toBe(false);
      expect(pendingApprovalCountForTests()).toBe(1);

      expect(
        tryConsumeApprovalReply(
          inbound('同意', { chatId: DM_P2P_CHAT, isDirect: true, senderId: OWNER }),
        ),
      ).toBe(true);
      await promise;
    });

    it('refuses a different person in their own private chat', async () => {
      const promise = imApprovalResolver(dmRequest());
      await settle();

      expect(
        tryConsumeApprovalReply(
          inbound('同意', { chatId: 'oc_other_p2p', isDirect: true, senderId: BYSTANDER }),
        ),
      ).toBe(false);
      expect(pendingApprovalCountForTests()).toBe(1);

      tryConsumeApprovalReply(
        inbound('同意', { chatId: DM_P2P_CHAT, isDirect: true, senderId: OWNER }),
      );
      await promise;
    });

    /*
      R3 (security review of 0b04b84a) — the DM branch trades chat identity for
      owner + privacy, which also drops the only thing tying the entry to the
      channel it was sent through. Inbound messages carry NO channel id
      (`inboundDispatcher.dispatch` takes `{platform, payload}`), so provenance
      is only unambiguous while the platform has exactly one enabled channel.
      A second one appearing makes the outstanding prompt ambiguous too, and an
      ambiguous answer is not an answer.
    */
    it('stops accepting the DM answer once a second channel could have carried it', async () => {
      const promise = imApprovalResolver(dmRequest());
      await settle();

      useIMChannelStore.setState({
        channels: {
          ...useIMChannelStore.getState().channels,
          'ch-other': {
            ...useIMChannelStore.getState().channels['ch-task']!,
            id: 'ch-other',
            name: 'Second Feishu app',
          },
        },
      });

      // Right person, right platform, private chat — but Abu can no longer
      // tell which of the two apps delivered the question.
      expect(
        tryConsumeApprovalReply(
          inbound('同意', { chatId: DM_P2P_CHAT, isDirect: true, senderId: OWNER }),
        ),
      ).toBe(false);
      expect(pendingApprovalCountForTests()).toBe(1);

      // Disabling the newcomer restores an unambiguous reading.
      useIMChannelStore.setState({
        channels: {
          ...useIMChannelStore.getState().channels,
          'ch-other': {
            ...useIMChannelStore.getState().channels['ch-other']!,
            enabled: false,
          },
        },
      });
      expect(
        tryConsumeApprovalReply(
          inbound('同意', { chatId: DM_P2P_CHAT, isDirect: true, senderId: OWNER }),
        ),
      ).toBe(true);
      await promise;
    });

    it('does not accept a DM answer when the prompt went out on another channel', async () => {
      const promise = imApprovalResolver(dmRequest());
      await settle();

      // The workspace's one enabled channel is now a DIFFERENT one from the
      // channel this prompt was armed with.
      seedOneChannel('ch-somewhere-else');

      expect(
        tryConsumeApprovalReply(
          inbound('同意', { chatId: DM_P2P_CHAT, isDirect: true, senderId: OWNER }),
        ),
      ).toBe(false);
      expect(pendingApprovalCountForTests()).toBe(1);
      await Promise.resolve();
      void promise;
    });

    it('sends the outcome receipt back to the same inbox', async () => {
      vi.useFakeTimers();
      const promise = imApprovalResolver(dmRequest());
      await vi.advanceTimersByTimeAsync(1);
      await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
      await promise;

      const receipt = sendCalls().find((c) => !c[1].content.startsWith('⚠️'));
      expect(receipt?.[0].outputChatId).toBe(OWNER);
      const receiptCall = mocks.send.mock.calls.find(
        (c) => !(c as unknown as SendCall)[1].content.startsWith('⚠️'),
      ) as unknown as unknown[];
      expect(receiptCall[3]).toBe('open_id');
    });
  });

  /*
    A group chat with NO bound owner is unanswerable by construction (U3 M5:
    unknown owner ⇒ private-only), which is why `approvalTarget.ts` refuses to
    BUILD one (R1) and no automation can produce this shape any more.

    The primitive still has to hold the line for any other caller, so the
    property is pinned here rather than deleted along with its producer: a
    delivered prompt nobody can answer is the exact sequence R1 exists to
    prevent — ask the room, ignore the room, then tell the room nobody
    answered.
  */
  it('cannot be answered in a group when the caller named no owner', async () => {
    vi.useFakeTimers();
    const promise = imApprovalResolver(
      seamRequest({
        imTarget: {
          platform: 'feishu',
          channelId: 'ch-task',
          chatId: TASK_CHAT,
          chatIdType: 'chat_id',
        },
        runLabel: '无人认领的任务',
      }),
    );
    await vi.advanceTimersByTimeAsync(1);

    expect(tryConsumeApprovalReply(inTaskChat('同意', { senderId: BYSTANDER }))).toBe(false);
    expect(tryConsumeApprovalReply(inTaskChat('同意', { senderId: OWNER }))).toBe(false);

    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
    await expect(promise).resolves.toMatchObject({ approved: false });
  });

  /*
    R4 — the cap is per destination as well as per conversation.

    A scheduled run mints a fresh conversation every time, so the
    per-conversation cap was one an automation walked straight through: three
    runs of one nightly task put nine prompts, each with its own five-minute
    deadline, into a single chat. The chat is what a human experiences, and it
    is also where the ambiguity lives — a bare 同意 answers the oldest armed
    prompt THERE, not the oldest in some conversation.
  */
  it('bounds prompts per destination chat, across separate runs', async () => {
    vi.useFakeTimers();
    const target = {
      platform: 'feishu',
      channelId: 'ch-task',
      chatId: TASK_CHAT,
      chatIdType: 'chat_id' as const,
      senderId: OWNER,
    };
    // Three runs, three conversations, one chat — the automation shape.
    for (let i = 0; i < MAX_PENDING_APPROVALS_PER_CONVERSATION; i++) {
      void requestImApproval({
        conversationId: `conv-run-${i}`,
        imTarget: target,
        prompt: `p${i}`,
      });
      await vi.advanceTimersByTimeAsync(1);
    }
    expect(pendingApprovalCountForTests())
      .toBe(MAX_PENDING_APPROVALS_PER_CONVERSATION);

    // A fourth run, in yet another fresh conversation, is refused on the
    // DESTINATION bound — the per-conversation count for it is zero.
    const fourth = requestImApprovalDetailed({
      conversationId: 'conv-run-3',
      imTarget: target,
      prompt: 'p3',
    });
    await vi.advanceTimersByTimeAsync(1);
    await expect(fourth).resolves.toEqual({ outcome: 'denied', cause: 'too_many' });
    expect(pendingApprovalCountForTests())
      .toBe(MAX_PENDING_APPROVALS_PER_CONVERSATION);

    // A different chat is a different inbox and is unaffected.
    void requestImApproval({
      conversationId: 'conv-run-4',
      imTarget: { ...target, chatId: 'oc_elsewhere' },
      prompt: 'p4',
    });
    await vi.advanceTimersByTimeAsync(1);
    expect(pendingApprovalCountForTests())
      .toBe(MAX_PENDING_APPROVALS_PER_CONVERSATION + 1);

    await vi.advanceTimersByTimeAsync(APPROVAL_TIMEOUT_MS);
  });
});

it('audit-runtime: an IM yes for one embedded scope must not authorize another host', async () => {
  useIMChannelStore.setState({sessions:{[session().key]:session()}});
  const frame = 'https://frame.example';
  const request = (host: string) => seamRequest({info:{
    command:'browser click ('+frame+')',level:'warn',reason:'click',kind:'browser',browserOperationClass:'interactive',
    browserOrigin:frame,browserPageOrigin:host,browserPermissionResource:'browse',
    browserPermissionTargets:[{origin:frame,embeddedIn:host}],allowPersistentGrant:false,
  }});
  const first = imApprovalResolver(request('https://first.example'));
  await settle();
  expect(tryConsumeApprovalReply(answer('同意','audit-first'))).toBe(true);
  expect((await first).approved).toBe(true);
  const second = imApprovalResolver(request('https://different.example'));
  await settle();
  tryConsumeApprovalReply(answer('拒绝','audit-second'));
  const result = await second;
  expect(result.approved).toBe(false);
  expect(promptSends()).toHaveLength(2);
});
