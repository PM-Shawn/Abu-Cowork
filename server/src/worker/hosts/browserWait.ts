import type { Page } from 'playwright-core';
import { isHighRiskUrl } from '../../../../abu-browser-shared/highRiskSites.mjs';
import { isVerificationUrl } from '../../../../abu-browser-shared/verificationSites.mjs';

interface PageSignals { password: boolean; oneTimeCode: boolean; resources: string[] }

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
