// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { DesignSystemProvider } from '@/components/ds/provider';
import { setLanguage } from '@/i18n';
import type { CloudConnection, CloudSnapshot } from '@/core/cloud/connection';
import { useRemoteControlStore } from '@/core/cloud/remoteControl';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import CloudSettings from './CloudSettings';

function fakeConnection(status: CloudSnapshot['status']) {
  const snapshot: CloudSnapshot = { status, server: null, revision: 1 };
  return {
    subscribe: () => () => {},
    getSnapshot: () => snapshot,
    start: vi.fn(async () => {}),
    onEvent: vi.fn(() => () => {}),
  } as unknown as CloudConnection;
}

describe('CloudSettings', () => {
  beforeEach(() => setLanguage('zh-CN'));
  afterEach(() => {
    cleanup();
    useRemoteControlStore.setState({ allowRemoteControl: false });
    setLanguage('system');
  });

  it('offers 允许远程控制这台电脑, off until it is turned on, and writes the choice the remote requests read', () => {
    render(
      <DesignSystemProvider>
        <CloudConnectionContext.Provider value={fakeConnection('unpaired')}>
          <CloudSettings />
        </CloudConnectionContext.Provider>
      </DesignSystemProvider>,
    );
    const toggle = screen.getByRole('switch', { name: '允许远程控制这台电脑' });
    expect(toggle).not.toBeChecked();
    expect(useRemoteControlStore.getState().allowRemoteControl).toBe(false);

    fireEvent.click(toggle);
    expect(useRemoteControlStore.getState().allowRemoteControl).toBe(true);
    expect(toggle).toBeChecked();

    fireEvent.click(toggle);
    expect(useRemoteControlStore.getState().allowRemoteControl).toBe(false);
  });
});
