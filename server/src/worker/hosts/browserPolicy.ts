import { evaluateBrowserPermissionGate } from '@/core/permissions/browserPermissionGate';
import { browserPermissionResourceFor, resolveBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { answersPageDialog, classifyBrowserTool, normalizeBrowserOrigin } from '@/core/permissions/browserToolPolicy';
import type { PermissionMode } from '@/core/permissions/permissionMode';
import type { RunPermissionCeiling } from '@/core/permissions/runPermissionCeiling';
import { isHighRiskUrl } from '../../../../abu-browser-shared/highRiskSites.mjs';

/** Tools that open, leave or keep a page; they act on no page content. */
const PAGE_MOVES = new Set(['abu-browser__navigate', 'abu-browser__create_tab', 'abu-browser__close_tab', 'abu-browser__retain_tab']);

/** The tool puts input into the page it names: a click, typing, a key, page code, a dialog answer or a file. */
export function actsOnPage(name: string, input: Record<string, unknown>): boolean {
  const opClass = classifyBrowserTool(name, input);
  if (!opClass) throw new Error('Unknown browser tool');
  return opClass !== 'read-only' && !PAGE_MOVES.has(name);
}

/**
 * `frames` are the documents the action reaches, whose website permissions apply. `paymentFrames` are the documents
 * whose payment website pauses an action on the page: the document it names with those above it, and each payment
 * document the page shows. Only an action on the page pauses for a payment; reading and moving between pages never do.
 */
export function evaluateCloudBrowserAction(options: {
  config: unknown; mode: PermissionMode; ceiling: RunPermissionCeiling | null;
  name: string; input: Record<string, unknown>; topUrl: string; frames: readonly { url: string; origin?: string | null }[];
  paymentFrames: readonly { url: string }[];
}) {
  const opClass = classifyBrowserTool(options.name, options.input);
  if (!opClass) throw new Error('Unknown browser tool');
  const top = normalizeBrowserOrigin(options.topUrl);
  const targets = options.frames.map(frame => {
    const origin = frame.origin === undefined ? normalizeBrowserOrigin(frame.url) : frame.origin;
    return { origin, embeddedIn: origin === top ? null : top };
  });
  targets.push({ origin: top, embeddedIn: null });
  const configured = resolveBrowserPermissionConfig(options.config, browserPermissionResourceFor(opClass), targets);
  return evaluateBrowserPermissionGate({
    opClass, configured, permissionMode: options.mode, runPermissionCeiling: options.ceiling,
    runMode: 'unattended', highRiskDisposition: 'pauseForPayment',
    highRisk: actsOnPage(options.name, options.input)
      && (isHighRiskUrl(options.topUrl) || options.paymentFrames.some(frame => isHighRiskUrl(frame.url))),
    originKnown: !!top, originResolved: !!top && targets.every(target => !!target.origin),
    answersPageDialog: answersPageDialog(options.name), toolTargetsPage: true, loginRequired: false,
    confirmationChannelAvailable: true, scriptInEmbeddedRegion: opClass === 'scripting' && targets.some(target => !!target.embeddedIn),
  });
}
