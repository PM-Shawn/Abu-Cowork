import { setMigratedBrowserSettings } from '@/test/migratedBrowserSettings';
/**
 * AuthGate Tests
 */
import { afterEach, beforeEach, describe, it, expect } from 'vitest';
import { resolveCapability, getBlockedToolsForLevel, getAllowedToolsForLevel, getCallbacksForLevel } from './authGate';
import { matchesToolName } from '../skill/toolFilter';
import { DEFAULT_BROWSER_OPERATION_POLICY } from '../permissions/browserToolPolicy';
import {
  __resetUnattendedConfirmationForTests,
  setUnattendedConfirmationResolver,
} from '../permissions/unattendedConfirmation';
import type { IMChannel } from '../../types/imChannel';

function makeChannel(overrides: Partial<IMChannel> = {}): IMChannel {
  return {
    id: 'ch1',
    platform: 'feishu',
    name: 'Test',
    appId: 'app1',
    appSecret: 'secret1',
    capability: 'safe_tools',
    allowedUsers: [],
    workspacePaths: [],
    sessionTimeoutMinutes: 30,
    maxRoundsPerSession: 50,
    enabled: true,
    status: 'connected',
    createdAt: 1_700_000_000_000, // filler (TESTING.md §3) — not asserted on
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe('resolveCapability', () => {
  it('empty whitelist → allow everyone at configured level', () => {
    const channel = makeChannel({ capability: 'read_tools', allowedUsers: [] });
    const result = resolveCapability('any_user', channel);
    expect(result).toEqual({ allowed: true, capability: 'read_tools', senderInAllowlist: false });
  });

  it('user in whitelist → allowed', () => {
    const channel = makeChannel({ allowedUsers: ['u1', 'u2'] });
    const result = resolveCapability('u1', channel);
    expect(result).toEqual({ allowed: true, capability: 'safe_tools', senderInAllowlist: true });
  });

  it('user NOT in whitelist → denied', () => {
    const channel = makeChannel({ allowedUsers: ['u1', 'u2'] });
    const result = resolveCapability('u3', channel);
    expect(result).toEqual({ allowed: false, reason: 'User not in whitelist' });
  });

  it('full capability + user not in whitelist → downgrade to safe_tools', () => {
    const channel = makeChannel({ capability: 'full', allowedUsers: [] });
    const result = resolveCapability('any_user', channel);
    expect(result).toEqual({ allowed: true, capability: 'safe_tools', senderInAllowlist: false });
  });

  it('full capability + user in whitelist → full', () => {
    const channel = makeChannel({ capability: 'full', allowedUsers: ['trusted_user'] });
    const result = resolveCapability('trusted_user', channel);
    expect(result).toEqual({ allowed: true, capability: 'full', senderInAllowlist: true });
  });

  it('chat_only → allowed with chat_only', () => {
    const channel = makeChannel({ capability: 'chat_only' });
    const result = resolveCapability('user1', channel);
    expect(result).toEqual({ allowed: true, capability: 'chat_only', senderInAllowlist: false });
  });

  // An empty allowlist lets everyone use the channel, so it marks nobody as trusted:
  // the default channel (safe_tools, empty allowlist) must not open past conversations.
  it.each(['chat_only', 'read_tools', 'safe_tools', 'full'] as const)('empty whitelist marks no sender as in the allowlist at %s', (capability) => {
    const result = resolveCapability('any_user', makeChannel({ capability, allowedUsers: [] }));
    expect(result).toMatchObject({ allowed: true, senderInAllowlist: false });
  });

  it.each(['chat_only', 'read_tools', 'safe_tools', 'full'] as const)('a sender named in a non-empty whitelist is marked at %s', (capability) => {
    const result = resolveCapability('u1', makeChannel({ capability, allowedUsers: ['u1', 'u2'] }));
    expect(result).toEqual({ allowed: true, capability, senderInAllowlist: true });
  });
});

// The read-only tier carries no browser capability at all — the same one
// sentence triggerPermission.ts enforces. channelRouter used to hard-code
// `blockedTools: [request_workspace]` for every tier, so an IM read_tools run
// still had the whole browser surface; and because a standing "always allow
// this site" grant makes registry.ts resolve the browser gate to 'allow'
// WITHOUT consulting the confirmation callback, the read-only callbacks could
// not claw that back. The ceiling has to hold at tool-list level.
describe('getBlockedToolsForLevel', () => {
  const BROWSER_TOOLS = [
    'click', 'fill', 'select', 'keyboard', 'execute_js', 'navigate',
    // Read-only tools the policy module never enumerates (registered
    // dynamically by the browser servers) — the namespace wildcard must catch
    // these too.
    'snapshot', 'query_js', 'screenshot', 'get_tabs',
  ];

  function blocks(level: Parameters<typeof getBlockedToolsForLevel>[0], tool: string): boolean {
    return getBlockedToolsForLevel(level).some((pattern) => matchesToolName(tool, pattern));
  }

  it('always blocks request_workspace + ask_user_question — an IM run cannot answer a UI dialog', () => {
    for (const level of ['chat_only', 'read_tools', 'safe_tools', 'full'] as const) {
      expect(getBlockedToolsForLevel(level), level).toContain('request_workspace');
      // ask_user_question renders a blocking desktop card the remote IM user
      // can't answer; blocked so the model asks in text instead.
      expect(getBlockedToolsForLevel(level), level).toContain('ask_user_question');
    }
  });

  it('read_tools gets no browser tools at all, on either browser server', () => {
    for (const tool of BROWSER_TOOLS) {
      expect(blocks('read_tools', `abu-browser__${tool}`), tool).toBe(true);
      expect(blocks('read_tools', `abu-browser-bridge__${tool}`), tool).toBe(true);
    }
  });

  it('chat_only is at least as strict as read_tools', () => {
    for (const tool of BROWSER_TOOLS) {
      expect(blocks('chat_only', `abu-browser__${tool}`), tool).toBe(true);
    }
  });

  it('leaves safe_tools and full otherwise untouched — no browser blocking', () => {
    for (const level of ['safe_tools', 'full'] as const) {
      expect(getBlockedToolsForLevel(level), level).toEqual(['request_workspace', 'ask_user_question']);
      expect(blocks(level, 'abu-browser__click'), level).toBe(false);
      expect(blocks(level, 'abu-browser__snapshot'), level).toBe(false);
    }
  });

  it('does not block non-browser tools whose names merely start similarly', () => {
    expect(blocks('read_tools', 'abu-browserish__click')).toBe(false);
    expect(blocks('read_tools', 'read_file')).toBe(false);
  });
});

// RB-02, IM half. Same hole as the trigger tier: the level's
// `commandConfirmCallback` returns false, but it is never reached for a
// workspace-internal command the strategy already resolved to 'allow'.
describe('getAllowedToolsForLevel', () => {
  it('caps read_tools at a positive roster that excludes every write tool', () => {
    const allowed = getAllowedToolsForLevel('read_tools') ?? [];
    expect(allowed).toContain('read_file');
    // send_file is an outbound exfiltration path: a read-only IM channel must
    // never be able to send workspace files out. It stays off the allowlist
    // (fail-closed), so read_tools can't call it.
    for (const tool of ['run_command', 'write_file', 'edit_file', 'delete_file', 'http_fetch', 'manage_mcp_server', 'send_file']) {
      expect(allowed.some((p) => matchesToolName(tool, p)), tool).toBe(false);
    }
  });

  it('caps chat_only and safe_tools explicitly while leaving full unrestricted', () => {
    // An empty array reads as "unrestricted" at every enforcement point
    // (`allowedTools?.length && ...`), so chat_only uses a never-match
    // sentinel instead of [].
    expect(getAllowedToolsForLevel('chat_only')).toEqual(['__chat_only_no_tools__']);
    expect(getAllowedToolsForLevel('safe_tools')).toEqual(expect.arrayContaining(['write_file']));
    expect(getAllowedToolsForLevel('safe_tools')).toContain('send_file');
    expect(getAllowedToolsForLevel('safe_tools')).not.toContain('run_command');
    expect(getAllowedToolsForLevel('full')).toBeUndefined();
  });

  it('keeps the safe_tools fallback callbacks fail-closed outside its pre-authorized run scope', async () => {
    const callbacks = getCallbacksForLevel('safe_tools');
    await expect(callbacks.commandConfirmCallback({ command: 'ls', level: 'safe' })).resolves.toBe(false);
    await expect(callbacks.filePermissionCallback({
      path: '/Users/testuser/Desktop/outside.txt',
      capability: 'read',
    })).resolves.toBe(false);
  });
});

// A capability tier may only remove authority. `full` used to answer every
// confirmation with `true`, so a chat message on a full channel auto-approved
// browser scripting — arbitrary code in the user's logged-in sessions, with
// nobody approving it. The operation-class policy is evaluated independently
// of the tier, so the tier can only ever be stricter than it.
describe('getCallbacksForLevel — full tier cannot loosen the browser operation policy', () => {
  const scriptingConfirm = {
    command: 'Browser action: abu-browser__execute_js',
    level: 'warn' as const,
    reason: 'runs a script in the page',
    kind: 'browser' as const,
    browserOperationClass: 'scripting' as const,
    browserPermissionResource: 'script' as const,
    browserPermissionTargets: [{ origin: 'https://allowed.com' }],
    browserOrigin: 'https://allowed.com',
  };

  beforeEach(() => {
    setMigratedBrowserSettings({
      browserSitePermissions: { 'https://allowed.com': 'allowed' },
      browserOperationPolicy: DEFAULT_BROWSER_OPERATION_POLICY,
      allowUnattendedBrowser: false,
    });
  });

  it('denies execute_js under the default policy', async () => {
    const callbacks = getCallbacksForLevel('full');
    await expect(callbacks.commandConfirmCallback(scriptingConfirm)).resolves.toBe(false);
  });

  it('still denies execute_js with the unattended master switch ON — the class is denied', async () => {
    setMigratedBrowserSettings({ allowUnattendedBrowser: true });
    const callbacks = getCallbacksForLevel('full');
    await expect(callbacks.commandConfirmCallback(scriptingConfirm)).resolves.toBe(false);
  });

  it('denies a browser confirmation that carries no operation class (treated as scripting)', async () => {
    setMigratedBrowserSettings({ allowUnattendedBrowser: true });
    const callbacks = getCallbacksForLevel('full');
    await expect(callbacks.commandConfirmCallback({
      command: 'Browser action: abu-browser__click',
      level: 'warn',
      reason: 'acts in your browser',
      kind: 'browser',
      browserOrigin: 'https://allowed.com',
    })).resolves.toBe(false);
  });

  it('approves an interactive action the unattended policy allows', async () => {
    setMigratedBrowserSettings({ allowUnattendedBrowser: true });
    const callbacks = getCallbacksForLevel('full');
    await expect(callbacks.commandConfirmCallback({
      ...scriptingConfirm,
      browserOperationClass: 'interactive',
      browserPermissionResource: 'browse',
      browserPermissionTargets: [{ origin: 'https://allowed.com' }],
    })).resolves.toBe(true);
  });

  it('answers no to a refusal notice, whatever the tier would otherwise say', async () => {
    setMigratedBrowserSettings({ allowUnattendedBrowser: true });
    const callbacks = getCallbacksForLevel('full');
    await expect(callbacks.commandConfirmCallback({
      ...scriptingConfirm,
      browserOperationClass: 'interactive', // a class the tier WOULD approve
      browserPermissionResource: 'browse',
      deniedNotice: 'the gate already refused this',
    })).resolves.toBe(false);
  });

  it('leaves non-browser confirmations at the tier\'s own answer', async () => {
    const callbacks = getCallbacksForLevel('full');
    await expect(callbacks.commandConfirmCallback({
      command: 'ls', level: 'safe', reason: '',
    })).resolves.toBe(true);
  });
});

describe('getCallbacksForLevel — denying tiers route through the unattended seam', () => {
  afterEach(() => {
    __resetUnattendedConfirmationForTests();
  });

  it.each(['chat_only', 'read_tools', 'safe_tools'] as const)(
    '%s stays fail-closed today',
    async (level) => {
      const callbacks = getCallbacksForLevel(level);
      await expect(callbacks.commandConfirmCallback({
        command: 'ls', level: 'safe', reason: '',
      })).resolves.toBe(false);
    },
  );

  it('passes the IM run\'s delivery target through the seam', async () => {
    const seen: Array<Record<string, unknown>> = [];
    setUnattendedConfirmationResolver(async (request) => {
      seen.push({ source: request.source, conversationId: request.conversationId, imTarget: request.imTarget });
      return { approved: false, reason: 'no channel' };
    });
    const callbacks = getCallbacksForLevel('safe_tools', {
      conversationId: 'conv-im-1',
      imTarget: { platform: 'feishu', channelId: 'ch1', chatId: 'chat-9' },
    });

    await callbacks.commandConfirmCallback({ command: 'ls', level: 'safe', reason: '' });

    expect(seen).toEqual([{
      source: 'im',
      conversationId: 'conv-im-1',
      imTarget: { platform: 'feishu', channelId: 'ch1', chatId: 'chat-9' },
    }]);
  });
});
