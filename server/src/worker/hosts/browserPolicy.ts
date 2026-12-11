import { evaluateBrowserPermissionGate } from '@/core/permissions/browserPermissionGate';
import { browserPermissionResourceFor, resolveBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { answersPageDialog, classifyBrowserTool, normalizeBrowserOrigin } from '@/core/permissions/browserToolPolicy';
import type { PermissionMode } from '@/core/permissions/permissionMode';
import type { RunPermissionCeiling } from '@/core/permissions/runPermissionCeiling';
import { isHighRiskUrl } from '../../../../abu-browser-shared/highRiskSites.mjs';

/**
 * `frames` are the documents the action reaches, whose website permissions apply. `pageFrames` are every document
 * of the tab: a payment shown anywhere on the page pauses the action, whichever frame it names.
 */
export function evaluateCloudBrowserAction(options: {
  config: unknown; mode: PermissionMode; ceiling: RunPermissionCeiling | null;
  name: string; input: Record<string, unknown>; topUrl: string; frames: readonly { url: string; origin?: string | null }[];
  pageFrames: readonly { url: string }[];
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
    highRisk: isHighRiskUrl(options.topUrl) || [...options.frames, ...options.pageFrames].some(frame => isHighRiskUrl(frame.url)),
    originKnown: !!top, originResolved: !!top && targets.every(target => !!target.origin),
    answersPageDialog: answersPageDialog(options.name), toolTargetsPage: true, loginRequired: false,
    confirmationChannelAvailable: true, scriptInEmbeddedRegion: opClass === 'scripting' && targets.some(target => !!target.embeddedIn),
  });
}
