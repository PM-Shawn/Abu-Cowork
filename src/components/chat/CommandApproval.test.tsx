// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ReactElement } from 'react';
import { cleanup, render as renderBare, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import CommandApproval, { type CommandConfirmRequest } from './CommandApproval';
import { Button } from '@/components/ds/button';
import { Dialog } from '@/components/ds/dialog';
import { DesignSystemProvider } from '@/components/ds/provider';
import { TextField } from '@/components/ds/text-field';
import { getI18n, initLanguage } from '@/i18n';
import { usePreviewStore } from '@/stores/previewStore';
import { useSettingsStore, __resetBrowserConfigPersistenceForTests } from '@/stores/settingsStore';
import { useToastStore } from '@/stores/toastStore';
import { createBrowserPermissionConfig, emptyBrowserSiteRule } from '@/core/permissions/browserPermissionConfig';
import { passSettleInterval } from '@/test/dsWindows';
import { setMigratedBrowserSettings } from '@/test/migratedBrowserSettings';

// Pins the browser-confirmation button set: which scopes are offered is a
// security decision made by the requester (allowPersistentGrant), and the
// "always allow this site" click must both persist the verdict and resolve
// the approval — a card that only did one of the two would either nag
// forever or grant without asking.
// An approval takes no pointer press for a moment after it appears; the keyboard is never held.
// These cases are about what each control answers and records, so the approval has been read when
// they begin: the clock it reads is past that moment once it is on the page.
const render = (ui: ReactElement) => {
  const view = renderBare(ui, { wrapper: ({ children }) => (
    <DesignSystemProvider onModalChange={usePreviewStore.getState().setDsModalOpen}>{children}</DesignSystemProvider>
  ) });
  passSettleInterval();
  return view;
};
// The card above the message field, found by the title it shows.
const card = (title?: string) => {
  const shown = screen.getByRole('group', { name: getI18n().cloud.waitingApproval });
  if (title !== undefined) expect(within(shown).getByRole('heading', { name: title })).toBeInTheDocument();
  return shown;
};

const originalLocksDescriptor = Object.getOwnPropertyDescriptor(navigator, 'locks');
function restoreNavigatorLocks() {
  if (originalLocksDescriptor) Object.defineProperty(navigator, 'locks', originalLocksDescriptor);
  else Reflect.deleteProperty(navigator, 'locks');
}

describe('CommandApproval', () => {
  beforeEach(() => {
    initLanguage('zh-CN');
    let writes = Promise.resolve<unknown>(undefined);
    const browserNavigator = navigator;
    Object.defineProperty(browserNavigator, 'locks', { configurable: true, value: { request: (_name: string, callback: () => unknown) => {
      const job = writes.then(callback); writes = job.catch(() => undefined); return job;
    } } });
    vi.stubGlobal('navigator', browserNavigator);
    __resetBrowserConfigPersistenceForTests();
    localStorage.clear();
    setMigratedBrowserSettings({ browserPermissionConfigV2: createBrowserPermissionConfig() });
  });

  afterEach(() => {
    cleanup(); vi.unstubAllGlobals(); restoreNavigatorLocks();
  });

  function renderDialog(overrides: Partial<CommandConfirmRequest>) {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <CommandApproval
        request={{
          command: 'abu-browser__navigate (https://example.com)',
          level: 'warn',
          reason: 'reason',
          kind: 'browser',
          browserPermissionResource: overrides.kind === 'browser-upload' ? 'upload' : 'browse',
          browserPermissionTargets: overrides.browserOrigin ? [{ origin: overrides.browserOrigin, embeddedIn: overrides.browserPageOrigin }] : [],
          ...overrides,
        }}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />,
    );
    return { onConfirm, onCancel };
  }

  it('offers a one-shot action and a resource-specific saved grant', () => {
    renderDialog({ browserOrigin: 'https://example.com', allowPersistentGrant: true });
    expect(screen.getByRole('button', { name: '仅允许这次' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '以后允许在此网站浏览' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeEnabled();
  });
  it.each(['browse', 'upload'] as const)('persists only the requested %s resource', async (resource) => {
    const user = userEvent.setup();
    const { onConfirm } = renderDialog({ browserOrigin: 'https://example.com', allowPersistentGrant: true, browserPermissionResource: resource });
    await user.click(screen.getByRole('button', { name: resource === 'browse' ? '以后允许在此网站浏览' : '以后允许向此网站上传' }));
    await waitFor(() => expect(useSettingsStore.getState().browserPermissionConfigV2).not.toEqual(createBrowserPermissionConfig()));
    const config = useSettingsStore.getState().browserPermissionConfigV2;
    expect(config.sites).toEqual({ 'https://example.com': { ...emptyBrowserSiteRule(), [resource]: 'allow' } });
    expect(config.embeddedSites).toEqual({});
    expect(onConfirm).toHaveBeenCalledOnce();
  });
  it('the narrow choice grants only this request and writes no site rule', async () => {
    const { onConfirm } = renderDialog({ browserOrigin: 'https://example.com', allowPersistentGrant: true });
    await userEvent.setup().click(screen.getByRole('button', { name: '仅允许这次' }));
    expect(useSettingsStore.getState().browserPermissionConfigV2.sites).toEqual({});
    expect(onConfirm).toHaveBeenCalledOnce();
  });
  it('shows and preserves embedded scope without granting the frame as a top-level site', async () => {
    const origin = 'https://frame.example'; const host = 'https://host.example';
    renderDialog({ browserOrigin: origin, browserPageOrigin: host, allowPersistentGrant: true });
    expect(screen.getByText(/仅在 https:\/\/host.example 中/)).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: '以后允许在此网站浏览' }));
    await waitFor(() => expect(useSettingsStore.getState().browserPermissionConfigV2).not.toEqual(createBrowserPermissionConfig()));
    const config = useSettingsStore.getState().browserPermissionConfigV2;
    expect(config.sites[origin]).toBeUndefined();
    expect(config.embeddedSites[host][origin]).toEqual({ upload: 'inherit', script: 'inherit', browse: 'allow' });
  });
  it('a multi-target grant writes every named scope and no other resource or site', async () => {
    const host = 'https://host.example'; const frame = 'https://frame.example';
    renderDialog({ browserOrigin: host, allowPersistentGrant: true, browserPermissionTargets: [{ origin: host }, { origin: frame, embeddedIn: host }] });
    expect(screen.getByText(new RegExp(frame))).toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole('button', { name: '以后允许在此网站浏览' }));
    await waitFor(() => expect(useSettingsStore.getState().browserPermissionConfigV2).not.toEqual(createBrowserPermissionConfig()));
    const config = useSettingsStore.getState().browserPermissionConfigV2;
    expect(config.sites).toEqual({ [host]: { ...emptyBrowserSiteRule(), browse: 'allow' } });
    expect(config.embeddedSites).toEqual({ [host]: { [frame]: { upload: 'inherit', script: 'inherit', browse: 'allow' } } });
  });
  it.each([
    { allowPersistentGrant: false }, { browserOrigin: undefined },
    { browserPermissionTargets: [] },
    { browserEmbeddedOrigins: Array.from({ length: 6 }, (_, i) => `https://f${i}.example`) },
  ])('cannot offer a permanent grant beyond the request authority: %j', (overrides) => {
    renderDialog({ browserOrigin: 'https://example.com', allowPersistentGrant: true, ...overrides });
    expect(screen.queryByRole('button', { name: /以后允许/ })).toBeNull();
  });
  it('offers to always allow scripts on the site, and writes only the script permission', async () => {
    const { onConfirm } = renderDialog({ browserOrigin: 'https://example.com', allowPersistentGrant: true,
      browserPermissionResource: 'script', browserPermissionTargets: [{ origin: 'https://example.com' }] });
    await userEvent.setup().click(screen.getByRole('button', { name: '以后在此网站允许执行脚本' }));
    await waitFor(() => expect(onConfirm).toHaveBeenCalledTimes(1));
    expect(useSettingsStore.getState().browserPermissionConfigV2.sites['https://example.com'])
      .toEqual({ ...emptyBrowserSiteRule(), script: 'allow' });
  });
  it('a save failure does not approve or hide the pending action', async () => {
    const write = vi.spyOn(useSettingsStore.getState(), 'grantBrowserPermissionTargets').mockResolvedValue(false);
    const { onConfirm } = renderDialog({ browserOrigin: 'https://example.com', allowPersistentGrant: true });
    await userEvent.setup().click(screen.getByRole('button', { name: '以后允许在此网站浏览' }));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '仅允许这次' })).toBeEnabled();
    write.mockRestore();
  });

  it('plain command confirmations are unchanged — two buttons, command wording', () => {
    renderDialog({ kind: 'command', browserOrigin: undefined, allowPersistentGrant: undefined });

    expect(screen.queryByRole('button', { name: /以后允许/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '允许这一次' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '拒绝' })).toBeInTheDocument();
  });

  // "Danger level decides whether you can settle it once and for all"
  // (permission plan §4.3). The dialog enforces that as a floor, so a caller
  // that misclassifies a high-consequence action still cannot mint a
  // permanent grant from it.
  describe('always-ask floor on the permanent grant', () => {
    it('withholds the permanent option for a danger-level browser action', () => {
      renderDialog({
        browserOrigin: 'https://bank.example.com',
        allowPersistentGrant: true,
        level: 'danger',
      });

      expect(screen.queryByRole('button', { name: /以后允许/ })).not.toBeInTheDocument();
      // The one-time approval and the block action both remain reachable.
      expect(screen.getByRole('button', { name: '仅允许这次' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '禁止此网站' })).toBeInTheDocument();
    });

    it('withholds the permanent option for self-extension requests', () => {
      renderDialog({
        kind: 'self-extension',
        browserOrigin: 'https://example.com',
        allowPersistentGrant: true,
      });

      expect(screen.queryByRole('button', { name: /以后允许/ })).not.toBeInTheDocument();
    });
  });

  // Blocking is the missing half of the site-verdict store: `getSiteVerdict`
  // has honoured 'denied' since v0.39.0 but nothing could write it, so the
  // only way to stop being asked was to approve.
  describe('block this site', () => {
    it('persists a denied verdict and refuses the pending action', async () => {
      const user = userEvent.setup();
      const { onConfirm, onCancel } = renderDialog({
        browserOrigin: 'https://evil.example.com',
        allowPersistentGrant: true,
      });

      await user.click(screen.getByRole('button', { name: '禁止此网站' }));

      await waitFor(() => expect(useSettingsStore.getState().browserPermissionConfigV2.sites['https://evil.example.com']?.blocked).toBe(true));
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it('is offered even when a permanent grant is forbidden (e.g. a high-risk site)', () => {
      renderDialog({ browserOrigin: 'https://example.com', allowPersistentGrant: false });

      expect(screen.queryByRole('button', { name: /以后允许/ })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: '禁止此网站' })).toBeInTheDocument();
    });

    it('overwrites an existing allow verdict for the same origin', async () => {
      const user = userEvent.setup();
      setMigratedBrowserSettings({ browserPermissionConfigV2: { ...createBrowserPermissionConfig(), sites: { 'https://example.com': { ...emptyBrowserSiteRule(), browse: 'allow' } } } });
      renderDialog({ browserOrigin: 'https://example.com', allowPersistentGrant: true });

      await user.click(screen.getByRole('button', { name: '禁止此网站' }));

      await waitFor(() => expect(useSettingsStore.getState().browserPermissionConfigV2.sites['https://example.com']?.blocked).toBe(true));
    });

    it('is not offered when the origin is unknown or the request is not a browser action', () => {
      renderDialog({ browserOrigin: undefined, allowPersistentGrant: true });
      expect(screen.queryByRole('button', { name: '禁止此网站' })).not.toBeInTheDocument();
      cleanup();

      renderDialog({ kind: 'command', browserOrigin: 'https://example.com' });
      expect(screen.queryByRole('button', { name: '禁止此网站' })).not.toBeInTheDocument();
    });
  });

  /**
   * Acceptance F5 — the upload question.
   *
   * It used to be asked with the generic browser box: the heading said
   * 「浏览器操作确认」, the line under it named `abu-browser__upload_file`, and
   * the button said 「确认执行」. A person reading that is told the name of an
   * identifier only this codebase uses, and is not told the one thing that
   * matters — that files are about to leave their machine, and for where.
   *
   * The site-scoped affordances are asserted alongside the wording on
   * purpose: an upload is a browser action, and the way this could go wrong
   * is by giving it its own heading and silently dropping its 「禁止此网站」
   * row along with the kind check that offered it.
   */
  describe('an upload asks its own question', () => {
    function renderUpload(overrides: Partial<CommandConfirmRequest> = {}) {
      return renderDialog({
        kind: 'browser-upload',
        command: '报价.csv (18 B), 明细.xlsx (1.2 MB) — 1.2 MB',
        browserUploadFileCount: 2,
        browserOrigin: 'https://oa.example.com',
        allowPersistentGrant: false,
        ...overrides,
      });
    }

    it('says how many files are going where, and confirms with 「确认上传」', () => {
      renderUpload();

      expect(screen.getByText('上传 2 个文件到 oa.example.com')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '确认上传' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '拒绝' })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '允许这一次' })).not.toBeInTheDocument();
    });

    it('never shows the internal tool name', () => {
      renderUpload();

      expect(document.body.textContent).not.toContain('abu-browser__');
      expect(screen.queryByText('浏览器操作确认')).toBeNull();
    });

    it('lists the files, their sizes and the total', () => {
      renderUpload();

      expect(screen.getByText('报价.csv (18 B), 明细.xlsx (1.2 MB) — 1.2 MB')).toBeInTheDocument();
    });

    it('counts one file in the singular', () => {
      renderUpload({ browserUploadFileCount: 1, command: '报价.csv (18 B)' });

      expect(screen.getByText('上传 1 个文件到 oa.example.com')).toBeInTheDocument();
    });

    /**
     * The files are going to a region the page merely hosts, not to the site
     * the user is looking at — the one distinction that changes whether this
     * upload is what they meant.
     */
    it('says so when the target is a region embedded in the page', () => {
      renderUpload({
        browserOrigin: 'https://vendor.example.net',
        browserPageOrigin: 'https://oa.example.com',
      });

      expect(
        screen.getByText('上传 2 个文件到 vendor.example.net（页面内嵌区域）'),
      ).toBeInTheDocument();
    });

    it('names the site generically when the origin could not be resolved', () => {
      renderUpload({ browserOrigin: undefined });

      expect(screen.getByText('上传 2 个文件到 这个网站')).toBeInTheDocument();
    });

    it('keeps the site grant and the block row an upload is entitled to', () => {
      renderUpload({ allowPersistentGrant: true });

      // The once/always split survives, in the upload's own verb.
      expect(screen.getByRole('button', { name: '仅本次上传' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '以后允许向此网站上传' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: '禁止此网站' })).toBeInTheDocument();
    });

    it('reads the same way in the other locale', () => {
      initLanguage('en-US');
      renderUpload();

      expect(screen.getByText('Upload 2 files to oa.example.com')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Confirm upload' })).toBeInTheDocument();
      initLanguage('zh-CN');
    });

    it('reads the same way in the other locale for one file', () => {
      initLanguage('en-US');
      renderUpload({ browserUploadFileCount: 1, command: 'quote.csv (18 B)' });

      expect(screen.getByText('Upload 1 file to oa.example.com')).toBeInTheDocument();
      initLanguage('zh-CN');
    });
  });
});

import { act as auditAct, fireEvent as auditFire } from '@testing-library/react';
import {createBrowserPermissionConfig as auditConfig} from '@/core/permissions/browserPermissionConfig';
describe('audit-review dialog replacement', () => {
 afterEach(() => {cleanup();vi.restoreAllMocks();});
 it('audit-ui: releases saving state for the next request without confirming the old one', async () => {
  initLanguage('zh-CN');
  useSettingsStore.setState({browserPermissionConfigV2:auditConfig()});
  let release!: (value: boolean) => void; let guard!: () => boolean;
  const write=vi.spyOn(useSettingsStore.getState(),'grantBrowserPermissionTargets').mockImplementation((_resource,_targets,current)=>{guard=current!;return new Promise(resolve=>{release=resolve;});});
  const first={command:'first',reason:'first',level:'warn',kind:'browser',browserOrigin:'https://first.example',browserPermissionResource:'browse',browserPermissionTargets:[{origin:'https://first.example'}],allowPersistentGrant:true} as CommandConfirmRequest;
  const next={...first,command:'second',reason:'second',browserOrigin:'https://second.example',browserPermissionResource:'upload',browserPermissionTargets:[{origin:'https://second.example'}]} as CommandConfirmRequest;
  const confirm=vi.fn(),cancel=vi.fn();
  const view=render(<CommandApproval request={first} onConfirm={confirm} onCancel={cancel}/>);
  auditFire.click(screen.getByRole('button',{name:'以后允许在此网站浏览'}));
  view.rerender(<CommandApproval request={next} onConfirm={confirm} onCancel={cancel}/>);
  expect(guard()).toBe(false);
  await auditAct(async()=>{release(false);});
  expect(write.mock.calls[0].slice(0,2)).toEqual(['browse',[{origin:'https://first.example'}]]);
  expect(confirm).not.toHaveBeenCalled();
  expect(screen.getByRole('button',{name:'仅允许这次'})).toBeEnabled();
 });
});

describe('audit-review dialog cancellation',()=>{
 afterEach(()=>{cleanup();vi.restoreAllMocks();});
 it('audit-cancel: ordinary cancellation invalidates the pending grant callback',async()=>{
  initLanguage('zh-CN');useSettingsStore.setState({browserPermissionConfigV2:auditConfig()});
  let release!: (value: boolean) => void; let guard!: () => boolean;
  vi.spyOn(useSettingsStore.getState(),'grantBrowserPermissionTargets').mockImplementation((_resource,_targets,current)=>{guard=current!;return new Promise(resolve=>{release=resolve;});});
  const request={command:'upload',reason:'upload',level:'warn',kind:'browser-upload',browserOrigin:'https://frame.example',browserPageOrigin:'https://host.example',browserPermissionResource:'upload',browserPermissionTargets:[{origin:'https://frame.example',embeddedIn:'https://host.example'}],allowPersistentGrant:true} as CommandConfirmRequest;
  const confirm=vi.fn(),cancel=vi.fn();
  render(<CommandApproval request={request} onConfirm={confirm} onCancel={cancel}/>);
  auditFire.click(screen.getByRole('button',{name:'以后允许向此网站上传'}));
  auditFire.click(screen.getByRole('button',{name:'拒绝'}));
  expect(guard()).toBe(false);
  await auditAct(async()=>release(false));
  expect(cancel).toHaveBeenCalledTimes(1);expect(confirm).not.toHaveBeenCalled();
 });
});

// What an answer means.
describe('command approval: only a press on its own buttons answers it', () => {
  const COMMAND = 'echo not-a-real-command';
  const ORIGIN = 'https://example.invalid';

  beforeEach(() => {
    initLanguage('zh-CN');
    useSettingsStore.setState({ browserPermissionConfigV2: auditConfig() });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  function commandRequest(overrides: Partial<CommandConfirmRequest> = {}): CommandConfirmRequest {
    return { command: COMMAND, level: 'warn', reason: 'needs a look', kind: 'command', ...overrides };
  }
  function browserRequest(overrides: Partial<CommandConfirmRequest> = {}): CommandConfirmRequest {
    return {
      command: 'open the page',
      level: 'warn',
      reason: 'needs a look',
      kind: 'browser',
      browserOrigin: ORIGIN,
      browserPermissionResource: 'browse',
      browserPermissionTargets: [{ origin: ORIGIN }],
      allowPersistentGrant: true,
      ...overrides,
    };
  }
  function open(request: CommandConfirmRequest, isRequestActive?: () => boolean) {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const view = render(
      <CommandApproval request={request} onConfirm={onConfirm} onCancel={onCancel} isRequestActive={isRequestActive} />,
    );
    return { onConfirm, onCancel, view };
  }
  const buttonNames = () => screen.getAllByRole('button').map((button) => button.textContent);
  // A write to the site rules that stays out until the test lets it land.
  function heldWrite(method: 'grantBrowserPermissionTargets' | 'setBrowserSiteBlocked') {
    let release!: (saved: boolean) => void;
    const write = vi.spyOn(useSettingsStore.getState(), method).mockImplementation(
      () => new Promise<boolean>((resolve) => { release = resolve; }),
    );
    return { write, release: (saved: boolean) => auditAct(async () => { release(saved); }) };
  }

  it('answers nothing by opening, and nothing by leaving the page', () => {
    const { onConfirm, onCancel, view } = open(commandRequest());
    expect(screen.getByRole('heading', { name: '操作确认' })).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();

    view.unmount();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('answers nothing on Escape: the request stays on the page', async () => {
    const { onConfirm, onCancel } = open(commandRequest());
    await userEvent.setup().keyboard('{Escape}{Escape}');
    expect(card('操作确认')).toBeInTheDocument();
    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('never confirms on Enter or Space pressed right after it opened', async () => {
    const user = userEvent.setup();
    const { onConfirm } = open(commandRequest());
    await user.keyboard('{Enter}');
    await user.keyboard(' ');
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('has no control but its answers', () => {
    open(commandRequest());
    expect(buttonNames()).toEqual(['拒绝', '允许这一次']);
  });

  it('cancels from 「拒绝」', async () => {
    const { onConfirm, onCancel } = open(commandRequest());
    await userEvent.setup().click(screen.getByRole('button', { name: '拒绝' }));
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('confirms once from 「允许这一次」', async () => {
    const { onConfirm, onCancel } = open(commandRequest());
    await userEvent.setup().click(screen.getByRole('button', { name: '允许这一次' }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('confirms nothing and writes no site rule for a request that is no longer the pending one', async () => {
    const user = userEvent.setup();
    const write = vi.spyOn(useSettingsStore.getState(), 'grantBrowserPermissionTargets');
    const block = vi.spyOn(useSettingsStore.getState(), 'setBrowserSiteBlocked');
    const { onConfirm, onCancel } = open(browserRequest(), () => false);
    await user.click(screen.getByRole('button', { name: '仅允许这次' }));
    await user.click(screen.getByRole('button', { name: '以后允许在此网站浏览' }));
    await user.click(screen.getByRole('button', { name: '禁止此网站' }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(block).not.toHaveBeenCalled();
  });

  it('has no confirming control for a blocked command', () => {
    open(commandRequest({ level: 'block' }));
    expect(screen.getByRole('heading', { name: '操作已阻止' })).toBeInTheDocument();
    expect(buttonNames()).toEqual(['拒绝']);
  });

  it('has no confirming control for a blocked browser action; blocking the site stays', () => {
    open(browserRequest({ level: 'block' }));
    expect(buttonNames()).toEqual(['禁止此网站', '拒绝']);
  });

  it('fires no second action while a standing grant is being saved', async () => {
    const user = userEvent.setup();
    const { write, release } = heldWrite('grantBrowserPermissionTargets');
    const block = vi.spyOn(useSettingsStore.getState(), 'setBrowserSiteBlocked');
    const { onConfirm, onCancel } = open(browserRequest());
    await user.click(screen.getByRole('button', { name: '以后允许在此网站浏览' }));
    expect(write).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole('button', { name: '仅允许这次' }));
    await user.click(screen.getByRole('button', { name: '以后允许在此网站浏览' }));
    await user.click(screen.getByRole('button', { name: '禁止此网站' }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(write).toHaveBeenCalledTimes(1);
    expect(block).not.toHaveBeenCalled();

    await release(true);
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
  });

  it('fires no second action while the site is being blocked', async () => {
    const user = userEvent.setup();
    const { write: block, release } = heldWrite('setBrowserSiteBlocked');
    const grant = vi.spyOn(useSettingsStore.getState(), 'grantBrowserPermissionTargets');
    const { onConfirm, onCancel } = open(browserRequest());
    await user.click(screen.getByRole('button', { name: '禁止此网站' }));
    expect(block.mock.calls).toEqual([[ORIGIN, true]]);

    await user.click(screen.getByRole('button', { name: '仅允许这次' }));
    await user.click(screen.getByRole('button', { name: '以后允许在此网站浏览' }));
    await user.click(screen.getByRole('button', { name: '禁止此网站' }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(block).toHaveBeenCalledTimes(1);
    expect(grant).not.toHaveBeenCalled();

    await release(true);
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('stays on screen, unanswered, when blocking the site cannot be saved', async () => {
    vi.spyOn(useSettingsStore.getState(), 'setBrowserSiteBlocked').mockResolvedValue(false);
    const { onConfirm, onCancel } = open(browserRequest());
    await userEvent.setup().click(screen.getByRole('button', { name: '禁止此网站' }));
    expect(screen.getByRole('alert')).toHaveTextContent('未能保存，已恢复上次确认的设置');
    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: '浏览器操作确认' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '仅允许这次' })).toBeEnabled();
  });

  it('stays on screen, unanswered, when the standing grant cannot be saved', async () => {
    vi.spyOn(useSettingsStore.getState(), 'grantBrowserPermissionTargets').mockResolvedValue(false);
    const { onConfirm, onCancel } = open(browserRequest());
    await userEvent.setup().click(screen.getByRole('button', { name: '以后允许在此网站浏览' }));
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: '浏览器操作确认' })).toBeInTheDocument();
  });

  it('shows the command once, as text, and the site address in no attribute but the title of its two site buttons', () => {
    open(browserRequest({ command: COMMAND }));
    expect(document.body.textContent?.split(COMMAND)).toHaveLength(2);

    const carriers: string[] = [];
    for (const element of Array.from(document.body.querySelectorAll('*'))) {
      for (const attribute of Array.from(element.attributes)) {
        const watched = attribute.name === 'title' || attribute.name === 'aria-label' || attribute.name.startsWith('data-');
        if (!watched) continue;
        if (attribute.value.includes('example.invalid') || attribute.value.includes('not-a-real-command')) {
          carriers.push(`${element.textContent} ${attribute.name}=${attribute.value}`);
        }
      }
    }
    expect(carriers).toEqual([
      `禁止此网站 title=${ORIGIN}`,
      `以后允许在此网站浏览 title=${ORIGIN}`,
    ]);
  });
});

// The approval as a card above the message field: where the focus starts, what the keys do,
// and what the windows over the conversation can and cannot do to it.
describe('command approval as a card', () => {
  const COMMAND = 'echo not-a-real-command';
  const ORIGIN = 'https://example.invalid';

  beforeEach(() => {
    initLanguage('zh-CN');
    useSettingsStore.setState({ browserPermissionConfigV2: auditConfig() });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  const command = (overrides: Partial<CommandConfirmRequest> = {}): CommandConfirmRequest => (
    { command: COMMAND, level: 'warn', reason: 'needs a look', kind: 'command', ...overrides }
  );
  const browser = (overrides: Partial<CommandConfirmRequest> = {}): CommandConfirmRequest => ({
    command: 'open the page',
    level: 'warn',
    reason: 'needs a look',
    kind: 'browser',
    browserOrigin: ORIGIN,
    browserPermissionResource: 'browse',
    browserPermissionTargets: [{ origin: ORIGIN }],
    allowPersistentGrant: true,
    ...overrides,
  });
  function open(request: CommandConfirmRequest) {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const view = render(<CommandApproval request={request} onConfirm={onConfirm} onCancel={onCancel} />);
    return { onConfirm, onCancel, view };
  }
  const approval = (name = '操作确认') => card(name);
  const button = (name: string) => screen.getByRole('button', { name });

  it('is a group on the page that says what it asks, and no window', () => {
    open(command());
    expect(approval()).toHaveAccessibleDescription('操作确认');
    expect(approval()).toHaveTextContent('以下命令需要你的确认才能执行：');
    expect(document.querySelector('[data-ds-layer]')).toBeNull();
    expect(usePreviewStore.getState().dsModalOpen).toBe(false);
  });

  it.each([
    ['a command', command(), '操作确认'],
    ['a dangerous command', command({ level: 'danger' }), '危险操作确认'],
    ['a blocked command', command({ level: 'block' }), '操作已阻止'],
    ['a browser action with a standing grant on offer', browser(), '浏览器操作确认'],
  ] as const)('opens with the focus on 「拒绝」: %s', (_name, request, title) => {
    open(request);
    expect(approval(title)).toBeInTheDocument();
    expect(button('拒绝')).toHaveFocus();
  });

  it('cancels on Enter pressed right after it opened', async () => {
    const { onConfirm, onCancel } = open(command());
    await userEvent.setup().keyboard('{Enter}');
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('cancels on Space pressed right after it opened', async () => {
    const { onConfirm, onCancel } = open(browser());
    await userEvent.setup().keyboard(' ');
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it('leaves the page around it in use, and a press there answers nothing', async () => {
    const user = userEvent.setup();
    const elsewhere = vi.fn();
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    render(
      <>
        <Button onClick={elsewhere}>Elsewhere</Button>
        <CommandApproval request={command()} onConfirm={onConfirm} onCancel={onCancel} />
      </>,
    );
    await user.click(button('Elsewhere'));
    await user.click(approval());
    expect(elsewhere).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(approval()).toBeInTheDocument();
  });

  it('lets Tab go from its answers on to the page', async () => {
    const user = userEvent.setup();
    render(
      <>
        <Button>Before</Button>
        <CommandApproval request={command()} onConfirm={vi.fn()} onCancel={vi.fn()} />
        <Button>After</Button>
      </>,
    );
    const seen: (string | null)[] = [];
    for (let presses = 0; presses < 2; presses += 1) {
      await user.tab();
      seen.push(document.activeElement!.textContent);
    }
    expect(seen).toEqual(['允许这一次', 'After']);
    for (let presses = 0; presses < 3; presses += 1) await user.tab({ shift: true });
    expect(button('Before')).toHaveFocus();
  });

  describe('the windows over the conversation', () => {
    beforeEach(() => { useToastStore.setState({ toasts: [] }); });
    const notices = () => useToastStore.getState().toasts.map((toast) => toast.title);
    interface PageProps {
      approvalShown?: boolean;
      search?: boolean;
      form?: boolean;
      busy?: boolean;
      dirty?: boolean;
      question?: boolean;
    }
    function harness() {
      const calls = {
        onConfirm: vi.fn(), onCancel: vi.fn(),
        onSearch: vi.fn(), onForm: vi.fn(), onQuestion: vi.fn(),
      };
      function Page({ approvalShown = false, search = false, form = false, busy = false, dirty = false, question = false }: PageProps) {
        return (
          <>
            {approvalShown && <CommandApproval request={command()} onConfirm={calls.onConfirm} onCancel={calls.onCancel} />}
            <Dialog open={search} onOpenChange={calls.onSearch} title="Search"><Button>Find</Button></Dialog>
            <Dialog open={form} onOpenChange={calls.onForm} busy={busy} dirty={dirty} title="Add a service">
              <TextField aria-label="Address" defaultValue="https://example.invalid/v1" />
            </Dialog>
            <Dialog open={question} onOpenChange={calls.onQuestion} role="alertdialog" title="Remove this item?" footer={<Button>Keep</Button>} />
          </>
        );
      }
      return { calls, Page };
    }
    const unanswered = (calls: ReturnType<typeof harness>['calls']) => {
      expect(calls.onConfirm).not.toHaveBeenCalled();
      expect(calls.onCancel).not.toHaveBeenCalled();
    };
    // Under an open window the page is out of the accessibility tree.
    const waiting = () => document.querySelector<HTMLElement>('[data-approval-card]');

    it('is not answered by a window that opens over it, nor by the Escape that closes the window', async () => {
      const { calls, Page } = harness();
      const view = render(<Page approvalShown />);
      view.rerender(<Page approvalShown search />);
      expect(screen.getByRole('dialog', { name: 'Search' })).toBeInTheDocument();
      expect(waiting()).toBeInTheDocument();

      await userEvent.setup().keyboard('{Escape}');
      expect(calls.onSearch.mock.calls).toEqual([[false]]);
      view.rerender(<Page approvalShown />);
      expect(approval()).toBeInTheDocument();
      await waitFor(() => expect(button('拒绝')).toHaveFocus());
      expect(notices()).toEqual([]);
      unanswered(calls);
    });

    it('holds presses back again once the window over it has gone', async () => {
      const { calls, Page } = harness();
      const view = render(<Page approvalShown search />);
      passSettleInterval();
      view.rerender(<Page approvalShown />);
      await waitFor(() => expect(usePreviewStore.getState().dsModalOpen).toBe(false));
      auditFire.pointerDown(button('允许这一次'));
      auditFire.click(button('允许这一次'), { detail: 1 });
      unanswered(calls);
      passSettleInterval();
      await userEvent.setup().click(button('允许这一次'));
      expect(calls.onConfirm).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['a window', { search: true }, 'dialog', 'Search'],
      ['a window with unsaved input', { form: true, dirty: true }, 'dialog', 'Add a service'],
      ['a window with work in progress', { form: true, busy: true, dirty: true }, 'dialog', 'Add a service'],
      ['a question', { question: true }, 'alertdialog', 'Remove this item?'],
    ] as const)('arrives under %s, which stays as it is with its focus, and one notice says so', (_name, open, role, name) => {
      const { calls, Page } = harness();
      const view = render(<Page {...open} />);
      const window = screen.getByRole(role, { name });
      const focused = document.activeElement;
      expect(window).toContainElement(focused as HTMLElement);
      view.rerender(<Page {...open} approvalShown />);

      expect(screen.getByRole(role, { name })).toBe(window);
      expect(window).not.toHaveAttribute('hidden');
      expect(focused).toHaveFocus();
      expect(waiting()).toBeInTheDocument();
      expect(notices()).toEqual(['需要你确认']);
      for (const call of [calls.onSearch, calls.onForm, calls.onQuestion]) expect(call).not.toHaveBeenCalled();
      unanswered(calls);

      view.rerender(<Page {...open} approvalShown />);
      view.rerender(<Page approvalShown />);
      expect(approval()).toBeInTheDocument();
      expect(notices()).toHaveLength(1);
      unanswered(calls);
    });

    it('is not answered by a question that is asked over it and answered', async () => {
      const { calls, Page } = harness();
      const view = render(<Page approvalShown />);
      view.rerender(<Page approvalShown question />);
      expect(screen.getByRole('alertdialog', { name: 'Remove this item?' })).toBeInTheDocument();
      expect(waiting()).toBeInTheDocument();

      await userEvent.setup().keyboard('{Escape}');
      expect(calls.onQuestion.mock.calls).toEqual([[false]]);
      unanswered(calls);

      view.rerender(<Page approvalShown />);
      unanswered(calls);
      expect(approval()).toBeInTheDocument();
    });
  });

  describe('what it shows', () => {
    it.each([
      ['warn', 'text-warning'],
      ['danger', 'text-danger'],
      ['block', 'text-danger'],
      ['safe', 'text-success'],
    ] as const)('marks the %s level with a status icon beside the title', (level, tone) => {
      open(command({ level }));
      const icon = screen.getByRole('heading').querySelector('svg');
      expect(icon).toHaveClass(tone);
      expect(icon).toHaveAttribute('aria-hidden', 'true');
    });

    it('scrolls what it asks about and keeps its answers outside the scrolling area', () => {
      open(command({ command: `echo ${'a'.repeat(5000)}` }));
      const area = approval().querySelector<HTMLElement>('.overflow-y-auto')!;
      expect(area.querySelector('pre code')).not.toBeNull();
      expect(area).not.toContainElement(button('拒绝'));
      expect(area).not.toContainElement(button('允许这一次'));
    });

    it.each([
      ['warn', 'status'],
      ['safe', 'status'],
      ['danger', 'alert'],
      ['block', 'alert'],
    ] as const)('gives the reason of a %s request as an inline message', (level, role) => {
      open(command({ level }));
      expect(screen.getByRole(role)).toHaveTextContent('needs a look');
    });

    it('shows no reason block without a reason', () => {
      open(command({ reason: '' }));
      expect(screen.queryByRole('status')).toBeNull();
    });

    it('shows the command in the code font, in an element E2E reads as code', () => {
      open(command());
      const text = screen.getByText(COMMAND);
      expect(text.tagName).toBe('CODE');
      expect(text.closest('pre')).toHaveClass('font-code');
    });

    it('has one filled button, the one-time confirmation', () => {
      open(browser());
      const filled = screen.getAllByRole('button').filter((candidate) => candidate.classList.contains('bg-emphasis'));
      expect(filled.map((candidate) => candidate.textContent)).toEqual(['仅允许这次']);
      expect(button('禁止此网站')).toHaveClass('text-danger');
    });

    it('keeps its buttons focusable and inert while a site rule is being saved; deny still cancels', async () => {
      const user = userEvent.setup();
      vi.spyOn(useSettingsStore.getState(), 'grantBrowserPermissionTargets').mockImplementation(() => new Promise<boolean>(() => undefined));
      const { onConfirm, onCancel } = open(browser());
      await user.click(button('以后允许在此网站浏览'));

      for (const name of ['仅允许这次', '以后允许在此网站浏览', '禁止此网站']) {
        expect(button(name)).toHaveAttribute('aria-disabled', 'true');
        expect(button(name)).not.toBeDisabled();
      }
      expect(button('拒绝')).not.toHaveAttribute('aria-disabled');
      expect(button('以后允许在此网站浏览')).toHaveFocus();

      await user.click(button('拒绝'));
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it('puts a failed save above the command, as an alert', async () => {
      vi.spyOn(useSettingsStore.getState(), 'setBrowserSiteBlocked').mockResolvedValue(false);
      open(browser({ command: COMMAND }));
      await userEvent.setup().click(button('禁止此网站'));
      const failed = screen.getByRole('alert');
      expect(failed).toHaveTextContent('未能保存，已恢复上次确认的设置');
      expect(failed.compareDocumentPosition(screen.getByText(COMMAND)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    });
  });
});

// The model's purpose explains a command to a person who cannot read it. It is the model's claim,
// so at every level the title and the description are the system's own, the purpose is one marked
// line, and the exact command is on the page without anything to open.
describe('command approval with a purpose', () => {
  const COMMAND = "cd /var/tmp/case && python3 - <<'EOF'\nprint(1)\nEOF";
  const PURPOSE = '把「合同」第 18 页转成图片';
  const PURPOSE_LINE = `这一步要做的事（AI 自述）：${PURPOSE}`;

  beforeEach(() => {
    initLanguage('zh-CN');
    useSettingsStore.setState({ browserPermissionConfigV2: auditConfig() });
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  const request = (overrides: Partial<CommandConfirmRequest> = {}): CommandConfirmRequest => (
    { command: COMMAND, level: 'warn', reason: 'needs a look', kind: 'command', purpose: PURPOSE, ...overrides }
  );
  function open(req: CommandConfirmRequest) {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const view = render(<CommandApproval request={req} onConfirm={onConfirm} onCancel={onCancel} />);
    return { onConfirm, onCancel, view };
  }
  const commandText = () => screen.queryByText((_, element) => element?.tagName === 'CODE' && element.textContent === COMMAND);

  it.each([
    ['warn', '操作确认', '以下命令需要你的确认才能执行：'],
    ['safe', '操作确认', '以下命令需要你的确认才能执行：'],
    ['danger', '危险操作确认', '以下命令可能造成数据丢失或系统变更：'],
  ] as const)('a %s command: the level title and description, the marked purpose line, the command in view', (level, title, description) => {
    open(request({ level }));
    // The title and the description are the level's own, never the purpose.
    const shown = card(title);
    expect(shown).toHaveTextContent(description);
    expect(screen.queryByRole('heading', { name: PURPOSE })).toBeNull();
    // The purpose is one line marked as the AI's own statement, with its brackets as written.
    expect(screen.getByText(PURPOSE_LINE)).toBeInTheDocument();
    // The command is on the page as it opens: nothing in the card expands or collapses.
    expect(commandText()?.closest('pre')).toHaveClass('font-code');
    expect(shown.querySelector('[aria-expanded]')).toBeNull();
    expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual(['拒绝', '允许这一次']);
  });

  it('a blocked command: the block title, the marked purpose line, the command in view, no confirm', () => {
    open(request({ level: 'block' }));
    expect(card('操作已阻止')).toBeInTheDocument();
    expect(screen.getByText(PURPOSE_LINE)).toBeInTheDocument();
    expect(commandText()).not.toBeNull();
    expect(screen.queryByRole('button', { name: '允许这一次' })).toBeNull();
  });

  it.each(['warn', 'safe', 'danger', 'block'] as const)('reads top to bottom for a %s command: system reason, purpose line, command', (level) => {
    open(request({ level }));
    const reason = screen.getByText('needs a look');
    const purposeLine = screen.getByText(PURPOSE_LINE);
    const command = commandText()!;
    expect(reason.compareDocumentPosition(purposeLine) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(purposeLine.compareDocumentPosition(command) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows the system reason as its own message, apart from the purpose', () => {
    open(request());
    expect(screen.getByRole('status')).toHaveTextContent('needs a look');
    expect(screen.getByRole('status')).not.toHaveTextContent(PURPOSE);
  });

  it('shows the purpose line and the command when the system gives no reason', () => {
    open(request({ reason: '' }));
    expect(screen.getByText(PURPOSE_LINE)).toBeInTheDocument();
    expect(commandText()).not.toBeNull();
  });

  it.each([
    ['missing', undefined],
    ['blank', '   '],
    ['the command itself', COMMAND],
    ['a path', '处理 /tmp/work/a.pdf'],
  ])('shows no purpose line for a purpose that is %s, and the same title and command', (_name, purpose) => {
    open(request({ purpose }));
    expect(screen.getByRole('heading', { name: '操作确认' })).toBeInTheDocument();
    expect(card()).not.toHaveTextContent('AI 自述');
    expect(commandText()).not.toBeNull();
  });

  it('never explains a browser action or an extension change by a purpose', () => {
    open(request({ kind: 'browser', browserOrigin: 'https://example.invalid', browserPermissionTargets: [], browserPermissionResource: 'browse' }));
    expect(card()).not.toHaveTextContent('AI 自述');
    cleanup();
    open(request({ kind: 'self-extension' }));
    expect(card()).not.toHaveTextContent('AI 自述');
  });

  it('reads in English for the English interface', () => {
    initLanguage('en-US');
    open(request({ purpose: 'Convert page 18 of the contract to an image' }));
    expect(screen.getByRole('heading', { name: 'Confirm Action' })).toBeInTheDocument();
    expect(screen.getByText('What this step is for (as described by the AI): Convert page 18 of the contract to an image')).toBeInTheDocument();
    expect(commandText()).not.toBeNull();
  });

  describe('keyboard and focus', () => {
    it('opens with the focus on 「拒绝」, and Enter pressed at once refuses', async () => {
      const { onCancel, onConfirm } = open(request());
      expect(screen.getByRole('button', { name: '拒绝' })).toHaveFocus();
      await userEvent.setup().keyboard('{Enter}');
      expect(onCancel).toHaveBeenCalledTimes(1);
      expect(onConfirm).not.toHaveBeenCalled();
    });

    it('confirms on a press on 「允许这一次」', async () => {
      const { onConfirm } = open(request());
      await userEvent.setup().click(screen.getByRole('button', { name: '允许这一次' }));
      expect(onConfirm).toHaveBeenCalledTimes(1);
    });
  });
});
