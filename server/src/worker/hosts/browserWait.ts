import type { Page } from 'playwright-core';
import type { DaemonChannel } from '../daemonChannel';
import { enterWait } from '../waits';
import { isHighRiskUrl } from '../../../../abu-browser-shared/highRiskSites.mjs';
import { isVerificationUrl } from '../../../../abu-browser-shared/verificationSites.mjs';

interface PageSignals { password: boolean; oneTimeCode: boolean; resources: string[] }

export async function requestBrowserVerification(daemon: Pick<DaemonChannel, 'request'>,
  page: { url: string; targetId: string }, input: Record<string, unknown>, toolUseId: string) {
  if (input.reason !== 'login' && input.reason !== 'verification') throw new Error('Invalid browser verification reason');
  const url = new URL(page.url);
  if (input.site !== url.hostname && input.site !== url.origin) return 'Error: The requested site differs from the current page';
  const handled = await daemon.request('approvals.lookup', { toolUseId });
  if (handled) return handled.decision === 'allow' ? 'The person completed the browser step.' : 'The person declined the browser step.';
  return enterWait(daemon, input.reason, toolUseId, { site: url.hostname, origin: url.origin, targetId: page.targetId });
}

export function browserWaitReason(url: string, signals: PageSignals) {
  if (isHighRiskUrl(url)) return 'payment';
  if (signals.oneTimeCode || signals.resources.some(isVerificationUrl)) return 'verification';
  return signals.password ? 'login' : null;
}

export async function inspectBrowserWait(page: Page) {
  const signals: PageSignals = { password: false, oneTimeCode: false, resources: [] };
  for (const frame of page.frames()) {
    signals.resources.push(frame.url(), ...await frame.locator('iframe[src], script[src]').evaluateAll(elements =>
      elements.map(element => (element as HTMLScriptElement | HTMLIFrameElement).src)));
    signals.password ||= await frame.locator('input[type=password i]:visible').count() > 0;
    signals.oneTimeCode ||= await frame.locator('input[autocomplete~="one-time-code" i]').count() > 0;
  }
  return browserWaitReason(page.url(), signals);
}
