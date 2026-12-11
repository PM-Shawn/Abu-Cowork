import type { NodeBrowserPage } from './nodeBrowserPage';
import { isHighRiskUrl } from '../../../../abu-browser-shared/highRiskSites.mjs';
import { isVerificationUrl } from '../../../../abu-browser-shared/verificationSites.mjs';

interface PageSignals { password: boolean; oneTimeCode: boolean; resources: string[] }

export function browserWaitReason(url: string, signals: PageSignals) {
  if (isHighRiskUrl(url)) return 'payment';
  if (signals.oneTimeCode || signals.resources.some(isVerificationUrl)) return 'verification';
  return signals.password ? 'login' : null;
}

function documentSignals(): PageSignals {
  const roots: (Document | ShadowRoot)[] = [document];
  const signals: PageSignals = { password: false, oneTimeCode: false, resources: [] };
  for (const root of roots) {
    for (const element of root.querySelectorAll('*')) {
      if (element.shadowRoot) roots.push(element.shadowRoot);
      if (element instanceof HTMLInputElement) {
        signals.password ||= element.type === 'password' && element.checkVisibility({ checkVisibilityCSS: true }) &&
          element.getBoundingClientRect().width > 0 && element.getBoundingClientRect().height > 0;
        signals.oneTimeCode ||= element.matches('[autocomplete~="one-time-code" i]');
      }
      if (element instanceof HTMLIFrameElement || element instanceof HTMLScriptElement) signals.resources.push(element.src);
    }
  }
  return signals;
}

export async function inspectBrowserWait(page: NodeBrowserPage, observed?: readonly { url: string; frameId: string; origin: string | null }[]) {
  const matches = [];
  for (const frame of observed ?? await page.frames()) {
    if (!frame.origin) continue;
    const target = page.resolve(frame.frameId);
    const signals = await target.world.inspect(documentSignals);
    signals.resources.push(frame.url);
    const kind = browserWaitReason(frame.url, signals);
    if (kind === 'payment') return { kind, target } as const;
    if (kind) matches.push({ kind, target } as const);
  }
  return matches.find(match => match.kind === 'verification') ?? matches[0] ?? null;
}

export async function screenContext(page: NodeBrowserPage) {
  const url = page.page.url();
  const origins = [];
  for (const frame of await page.frames()) {
    if (!frame.origin) continue;
    const focused = await page.resolve(frame.frameId).world.inspect(() => {
      let active = document.activeElement;
      while (active?.shadowRoot?.activeElement) active = active.shadowRoot.activeElement;
      return document.hasFocus() && active !== null && !active.matches('iframe,frame');
    });
    if (focused) origins.push(frame.origin);
  }
  return { url, focusOrigin: page.page.url() === url && origins.length === 1 ? origins[0] : null };
}
