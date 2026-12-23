import { z } from 'zod';
import type { ToolExecutionContext, ToolResult } from '@/types';
import { SIGN_IN_FAILURES, SIGN_IN_OPEN_TOOL, signInToolUseIds, type SignInFailureKind } from '@abu/protocol/worker';
import { resolveBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { normalizeBrowserOrigin } from '@/core/permissions/browserToolPolicy';
import type { DaemonChannel } from '../daemonChannel';
import type { BrowserTakeover } from './browserTakeover';
import { createEnvFiles } from './envFiles';

const openedTab = z.object({ tabId: z.int(), url: z.url() });

/**
 * Why a sign-in ended without the person finishing it, as one of a few kinds (`SIGN_IN_FAILURES`). Its message
 * holds nothing a page or a tool said, so it may be written to the server log.
 */
export class SignInFailure extends Error {
  override readonly name = 'SignInFailure';
  constructor(kind: SignInFailureKind) { super(SIGN_IN_FAILURES[kind]); }
}

/** What a worker says of a failed sign-in, to its log and to the daemon: the kind, else the type of the error. */
export function signInFailureText(error: unknown): string {
  return error instanceof SignInFailure ? error.message : `unexpected ${error instanceof Error ? error.name : 'failure'}`;
}

/**
 * 「重新登录」: opens `url` in the browser of environment `sessionId` and hands the page to the person, through the
 * tools a task uses (`create_tab`, then `request_user_verification`), so the website permissions, the screen, the
 * input checks and the windows of a takeover are the ones of a task. Returns once the person finished and the
 * browser closed; throws when the page could not be opened or the person did not finish.
 */
export async function signInBrowser(options: {
  daemon: DaemonChannel;
  signal: AbortSignal;
  takeover: BrowserTakeover;
  /** The website permissions the desktops synced. */
  config(): unknown;
  sessionId: string;
  url: string;
}): Promise<void> {
  const { daemon, sessionId, signal } = options;
  const browser = await (await import('./cloudBrowserTools')).createCloudBrowserTools({
    daemon, env: createEnvFiles(daemon), runId: sessionId, conversationId: sessionId, environmentId: sessionId,
    config: options.config, mode: () => 'standard', ceiling: null, signal, takeover: options.takeover,
    // A failure of the browser ends the calls below with it; what it says is not written anywhere.
    notifyFailure: () => {},
  });
  // The daemon answers a sign-in worker for these two calls and no other.
  const ids = signInToolUseIds(sessionId);
  const call = (toolCallId: string, name: string, input: Record<string, unknown>): Promise<ToolResult> => {
    const tool = browser.tools.find(candidate => candidate.name === name);
    if (!tool) throw new Error(`The browser has no ${name} tool`);
    const context: ToolExecutionContext = { toolCallId, conversationId: sessionId, abortSignal: signal };
    return tool.execute(input, context);
  };
  try {
    // Whether the person finished is what the daemon recorded for the call the page waited under, never the wording of
    // a tool's answer.
    const finished = async (toolUseId: string) => {
      for (;;) {
        const answer = await daemon.request('approvals.lookup', { toolUseId });
        if (answer?.decision !== 'confirm') return answer?.decision === 'allow';
        signal.throwIfAborted();
        await daemon.request('wait.enter', { kind: 'login', toolUseId, detail: { origin: new URL(options.url).origin } });
      }
    };
    // A failure is reported by its kind. What a page or a tool said (an address, a title, an error text that quotes
    // the page) is never written to the log.
    const refused = resolveBrowserPermissionConfig(options.config(), 'browse', [{ origin: normalizeBrowserOrigin(options.url), embeddedIn: null }]);
    if (refused.decision === 'deny') throw new SignInFailure('blocked');
    const opened = await call(ids.open, SIGN_IN_OPEN_TOOL, { url: options.url });
    // A page that shows its sign-in at once is handed over while it opens.
    if (await finished(ids.open)) return;
    if (signal.aborted) throw new SignInFailure('stopped');
    // The tool answers the opened tab as JSON text; any other answer means that no page opened.
    const page = await Promise.resolve(opened).then(answer => openedTab.parse(JSON.parse(String(answer))))
      .then(undefined, () => { throw new SignInFailure('notOpened'); });
    await call(ids.page, 'abu-browser__request_user_verification', {
      reason: 'login', site: new URL(page.url).origin, tabId: page.tabId,
    });
    if (!await finished(ids.page)) throw new SignInFailure('unfinished');
  } finally {
    await browser.close();
  }
}
