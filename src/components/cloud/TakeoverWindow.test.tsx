// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { RpcErrorCode } from '@abu/protocol';
import { DesignSystemProvider } from '@/components/ds/provider';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { CloudDisconnectedError, CloudRpcError } from '@/core/cloud/client';
import type { CloudConnection, CloudSnapshot } from '@/core/cloud/connection';
import type { CloudTakeoverEvent, ScreencastFrameHeader } from '@/core/cloud/bridge';
import { closeCloudTakeover, getCloudTakeoverState, openCloudRelogin, openCloudTakeover } from '@/core/cloud/takeover';
import { setLanguage } from '@/i18n';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import TakeoverButton from './TakeoverButton';
import TakeoverWindow from './TakeoverWindow';

type CloudReply = { ok: true; value: unknown } | { ok: false; error: { code: string; message: string } };
type CloudFn = (action: string, request?: Record<string, unknown>) => Promise<CloudReply>;

type ShellGlobal = typeof globalThis & {
  __ABU_SHELL__?: {
    cloud?: CloudFn;
    subscribeCloudTakeoverEvents?: (cb: (event: CloudTakeoverEvent) => void) => () => void;
  };
};

const LINE = { serverId: 'office', deviceId: 'desktop-1', dataEpoch: 'epoch-1' };

function createFakeConnection(overrides: Partial<{
  openBrowserTakeover: ReturnType<typeof vi.fn>;
  sendBrowserTakeoverInput: ReturnType<typeof vi.fn>;
  completeBrowserTakeover: ReturnType<typeof vi.fn>;
  cancelBrowserTakeover: ReturnType<typeof vi.fn>;
  openBrowserRelogin: ReturnType<typeof vi.fn>;
}> = {}) {
  const snapshot: CloudSnapshot = {
    status: 'connected',
    server: {
      deviceId: 'desktop-1',
      serverId: 'office',
      serverName: 'Office',
      serverEndpointId: 'ep-1',
    },
    revision: 1,
    dataEpoch: LINE.dataEpoch,
  };
  let transfers = 0;
  return {
    subscribe: vi.fn(() => () => {}),
    getSnapshot: vi.fn(() => snapshot),
    start: vi.fn(async () => {}),
    openBrowserTakeover: overrides.openBrowserTakeover ?? vi.fn(async () => ({
      transferId: `transfer-${++transfers}`,
      kind: 'screencast' as const,
      offset: 0,
    })),
    openBrowserRelogin: overrides.openBrowserRelogin ?? vi.fn(async () => ({
      transferId: `relogin-${++transfers}`,
      kind: 'screencast' as const,
      offset: 0,
    })),
    sendBrowserReloginInput: vi.fn(async () => {}),
    completeBrowserRelogin: vi.fn(async () => {}),
    sendBrowserTakeoverInput: overrides.sendBrowserTakeoverInput ?? vi.fn(async () => {}),
    completeBrowserTakeover: overrides.completeBrowserTakeover ?? vi.fn(async () => {}),
    cancelBrowserTakeover: overrides.cancelBrowserTakeover ?? vi.fn(async () => {}),
  };
}

function frameHeader(frameId: number, url = 'https://shop.example/login'): ScreencastFrameHeader {
  return { frameId, size: 2, width: 800, height: 600, url, focusOrigin: new URL(url).origin };
}

function rect(left: number, top: number, width: number, height: number) {
  return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top, toJSON: () => ({}) };
}

describe('TakeoverWindow', () => {
  let listeners: Set<(event: CloudTakeoverEvent) => void>;
  let cloudMock: ReturnType<typeof vi.fn<CloudFn>>;
  let revokeUrlSpy: ReturnType<typeof vi.spyOn>;
  let urlCount = 0;

  function emitEvent(event: CloudTakeoverEvent) {
    act(() => {
      for (const listener of listeners) listener(event);
    });
  }

  function emitFrame(transferId: string, header: ScreencastFrameHeader) {
    emitEvent({ type: 'frame', transferId, header, jpeg: new Uint8Array([0xff, header.frameId]) });
  }

  function renderWindow(connection: ReturnType<typeof createFakeConnection>) {
    return render(
      <DesignSystemProvider>
        <CloudConnectionContext.Provider value={connection as unknown as CloudConnection}>
          <TakeoverWindow />
        </CloudConnectionContext.Provider>
      </DesignSystemProvider>,
    );
  }

  /** Opens the window and puts the first frame on screen. */
  async function openWithFrame(connection: ReturnType<typeof createFakeConnection>, header = frameHeader(1)) {
    renderWindow(connection);
    act(() => openCloudTakeover('conv-1'));
    await waitFor(() => expect(cloudMock).toHaveBeenCalledWith('takeover.open', expect.anything()));
    emitFrame('transfer-1', header);
    const image = await screen.findByRole('img', { name: '云端浏览器画面' });
    fireEvent.load(image);
    await waitFor(() => expect(connection.sendBrowserTakeoverInput).toHaveBeenCalledWith(
      LINE, 'conv-1', 'transfer-1', { kind: 'frameAck', frameId: header.frameId },
    ));
    connection.sendBrowserTakeoverInput.mockClear();
    return image;
  }

  beforeEach(() => {
    setLanguage('zh-CN');
    listeners = new Set();
    urlCount = 0;
    vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:takeover-${++urlCount}`);
    revokeUrlSpy = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    cloudMock = vi.fn<CloudFn>(async (action: string) => {
      if (action === 'takeover.open') return { ok: true as const, value: { transferId: 'transfer-1' } };
      if (action === 'takeover.close') return { ok: true as const, value: null };
      return { ok: false as const, error: { code: 'invalid', message: 'unexpected' } };
    });
    (globalThis as ShellGlobal).__ABU_SHELL__ = {
      cloud: cloudMock,
      subscribeCloudTakeoverEvents: (cb) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    };
  });

  afterEach(() => {
    act(() => closeCloudTakeover());
    cleanup();
    vi.restoreAllMocks();
    delete (globalThis as ShellGlobal).__ABU_SHELL__;
    setLanguage('system');
  });

  it('shows the frame and its origin only, and confirms each frame once it is on screen', async () => {
    const connection = createFakeConnection();
    useCloudTaskStore.getState().applyRunState({ conversationId: 'conv-1', state: 'waiting', waitingFor: 'login' });
    renderWindow(connection);
    act(() => openCloudTakeover('conv-1'));
    expect(screen.getByText('需要登录 · 完成后点右侧「完成了」')).toBeInTheDocument();
    act(() => useCloudTaskStore.setState({ conversations: {} }));

    await waitFor(() => expect(connection.openBrowserTakeover).toHaveBeenCalledWith(LINE, 'conv-1'));
    await waitFor(() => expect(cloudMock).toHaveBeenCalledWith('takeover.open', {
      serverId: 'office',
      header: { transferId: 'transfer-1', kind: 'screencast', offset: 0 },
    }));
    // The window reads the app's connection; it starts nothing of its own.
    expect(connection.start).not.toHaveBeenCalled();
    expect(screen.getByText('正在打开云端浏览器画面…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '完成了' })).toHaveAttribute('title', '画面加载完成后可点击');

    emitFrame('transfer-1', frameHeader(1, 'https://shop.example/account/login?next=%2Forders'));
    const image = await screen.findByRole('img', { name: '云端浏览器画面' });
    expect(image).toHaveAttribute('src', 'blob:takeover-1');
    // Not on screen yet: nothing confirmed, and 「完成了」 waits for a frame on screen.
    expect(connection.sendBrowserTakeoverInput).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '完成了' })).toBeDisabled();

    fireEvent.load(image);
    expect(connection.sendBrowserTakeoverInput).toHaveBeenCalledWith(LINE, 'conv-1', 'transfer-1', { kind: 'frameAck', frameId: 1 });
    expect(screen.getByTestId('takeover-origin')).toHaveTextContent(/^https:\/\/shop\.example$/);
    expect(screen.getByRole('button', { name: '完成了' })).toBeEnabled();

    emitFrame('transfer-1', frameHeader(2, 'https://pay.example/checkout?id=42'));
    await waitFor(() => expect(image).toHaveAttribute('src', 'blob:takeover-2'));
    expect(connection.sendBrowserTakeoverInput).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('takeover-origin')).toHaveTextContent(/^https:\/\/shop\.example$/);

    // Until the second frame is on screen, input names the first one, which the user sees.
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 800, 600));
    fireEvent.mouseMove(image, { clientX: 10, clientY: 10 });
    expect(connection.sendBrowserTakeoverInput).toHaveBeenLastCalledWith(LINE, 'conv-1', 'transfer-1', expect.objectContaining({
      kind: 'mouse', type: 'mouseMoved', frameId: 1,
    }));
    expect(revokeUrlSpy).not.toHaveBeenCalledWith('blob:takeover-1');

    fireEvent.load(image);
    expect(connection.sendBrowserTakeoverInput).toHaveBeenLastCalledWith(LINE, 'conv-1', 'transfer-1', { kind: 'frameAck', frameId: 2 });
    expect(screen.getByTestId('takeover-origin')).toHaveTextContent(/^https:\/\/pay\.example$/);
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:takeover-1');
  });

  it('scales mouse coordinates for both 0.5x and 2x display scales', async () => {
    const connection = createFakeConnection();
    const image = await openWithFrame(connection, frameHeader(3));

    // Scale 0.5: rendered 400x300 for 800x600 viewport
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(rect(100, 50, 400, 300));
    fireEvent.mouseDown(image, { clientX: 150, clientY: 110, button: 0, buttons: 1, detail: 1 });
    fireEvent.mouseUp(image, { clientX: 150, clientY: 110, button: 0, buttons: 0, detail: 1 });
    fireEvent.mouseMove(image, { clientX: 200, clientY: 170, buttons: 0 });
    const wheelEvent = new WheelEvent('wheel', { bubbles: true, cancelable: true, deltaX: 0, deltaY: 120 });
    Object.defineProperties(wheelEvent, {
      clientX: { value: 200 },
      clientY: { value: 170 },
    });
    fireEvent(image, wheelEvent);

    expect(connection.sendBrowserTakeoverInput.mock.calls.map(([, , , input]) => input)).toEqual([
      { kind: 'mouse', frameId: 3, type: 'mousePressed', x: 100, y: 120, button: 'left', buttons: 1, clickCount: 1 },
      { kind: 'mouse', frameId: 3, type: 'mouseReleased', x: 100, y: 120, button: 'left', buttons: 0, clickCount: 1 },
      { kind: 'mouse', frameId: 3, type: 'mouseMoved', x: 200, y: 240, button: 'none', buttons: 0 },
      { kind: 'mouse', frameId: 3, type: 'mouseWheel', x: 200, y: 240, deltaX: 0, deltaY: 120 },
    ]);

    connection.sendBrowserTakeoverInput.mockClear();

    // Scale 2, after the window grew: rendered 1600x1200 for 800x600 viewport
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(rect(10, 20, 1600, 1200));
    fireEvent.mouseDown(image, { clientX: 210, clientY: 260, button: 2, buttons: 2, detail: 2, shiftKey: true, metaKey: true });
    expect(connection.sendBrowserTakeoverInput).toHaveBeenCalledWith(LINE, 'conv-1', 'transfer-1', {
      kind: 'mouse', frameId: 3, type: 'mousePressed', x: 100, y: 120, button: 'right', buttons: 2, clickCount: 2, modifiers: 4 | 8,
    });
  });

  it('keeps a press that leaves the image on the image until it is released', async () => {
    const connection = createFakeConnection();
    const image = await openWithFrame(connection);
    const capture = vi.spyOn(image, 'setPointerCapture');
    fireEvent.pointerDown(image, { pointerId: 7 });
    expect(capture).toHaveBeenCalledWith(7);
  });

  it('sends no key during input method composition, its text once at compositionend, and pasted text', async () => {
    const connection = createFakeConnection();
    await openWithFrame(connection, frameHeader(4));
    const input = screen.getByRole('textbox', { name: '向云端浏览器输入文字' });

    fireEvent.compositionStart(input);
    fireEvent.keyDown(input, { key: 'Process', code: 'KeyZ', keyCode: 229 });
    fireEvent.keyUp(input, { key: 'z', code: 'KeyZ' });
    fireEvent.change(input, { target: { value: 'zhong' } });
    fireEvent.compositionUpdate(input, { data: '中' });
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 229 });
    expect(connection.sendBrowserTakeoverInput).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: '中文密码' } });
    fireEvent.compositionEnd(input, { data: '中文密码' });
    // The release of the key that confirmed the words belongs to the input method too.
    fireEvent.keyUp(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
    expect(connection.sendBrowserTakeoverInput.mock.calls).toEqual([
      [LINE, 'conv-1', 'transfer-1', { kind: 'text', frameId: 4, text: '中文密码' }],
    ]);

    connection.sendBrowserTakeoverInput.mockClear();
    fireEvent.keyDown(input, { key: 'v', code: 'KeyV', keyCode: 86, metaKey: true });
    fireEvent.paste(input, {
      clipboardData: { getData: (type: string) => (type === 'text/plain' ? '123456' : '') },
    });
    fireEvent.keyUp(input, { key: 'v', code: 'KeyV', keyCode: 86 });
    expect(connection.sendBrowserTakeoverInput.mock.calls).toEqual([
      [LINE, 'conv-1', 'transfer-1', { kind: 'text', frameId: 4, text: '123456' }],
    ]);

    connection.sendBrowserTakeoverInput.mockClear();
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
    fireEvent.keyUp(input, { key: 'Enter', code: 'Enter', keyCode: 13 });
    fireEvent.keyDown(input, { key: 'A', code: 'KeyA', keyCode: 65, shiftKey: true });
    expect(connection.sendBrowserTakeoverInput.mock.calls.map(([, , , sent]) => sent)).toEqual([
      { kind: 'key', frameId: 4, type: 'keyDown', key: 'Enter', code: 'Enter', text: '\r', windowsVirtualKeyCode: 13 },
      { kind: 'key', frameId: 4, type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
      { kind: 'key', frameId: 4, type: 'keyDown', key: 'A', code: 'KeyA', text: 'A', windowsVirtualKeyCode: 65, modifiers: 8 },
    ]);
  });

  it('keeps Tab in the window and switches between the toolbar and input with F6', async () => {
    const connection = createFakeConnection();
    await openWithFrame(connection);
    const input = screen.getByRole('textbox');
    input.focus();
    for (const shiftKey of [false, true]) {
      expect(fireEvent.keyDown(input, { key: 'Tab', code: 'Tab', shiftKey })).toBe(true);
      fireEvent.keyUp(input, { key: 'Tab', code: 'Tab', shiftKey });
    }
    fireEvent.keyDown(input, { key: 'F6', code: 'F6' });
    const done = screen.getByRole('button', { name: '完成了' });
    expect(done).toHaveFocus();
    fireEvent.keyDown(done, { key: 'F6', code: 'F6' });
    expect(input).toHaveFocus();
    expect(connection.sendBrowserTakeoverInput).not.toHaveBeenCalledWith(LINE, 'conv-1', 'transfer-1', expect.objectContaining({ kind: 'key' }));
  });

  it('ignores focusChanged and retries the stream after other errors', async () => {
    const sendInput = vi.fn(async (_line: typeof LINE, _conv: string, _tid: string, input: { kind: string }) => {
      if (input.kind === 'mouse') throw new CloudRpcError(RpcErrorCode.focusChanged, 'focusChanged');
      if (input.kind === 'key') throw new CloudRpcError(RpcErrorCode.inputFailed, 'inputFailed');
    });
    const connection = createFakeConnection({ sendBrowserTakeoverInput: sendInput });
    const image = await openWithFrame(connection);
    vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 800, 600));

    fireEvent.mouseDown(image, { clientX: 50, clientY: 50, button: 0, buttons: 1, detail: 1 });
    await waitFor(() => expect(sendInput).toHaveBeenCalledWith(LINE, 'conv-1', 'transfer-1', expect.objectContaining({ kind: 'mouse' })));
    await act(async () => {});
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByRole('button', { name: '完成了' })).toBeInTheDocument();
    expect(cloudMock).not.toHaveBeenCalledWith('takeover.close', expect.anything());

    fireEvent.keyDown(screen.getByRole('textbox', { name: '向云端浏览器输入文字' }), { key: 'a', code: 'KeyA' });

    expect(await screen.findByRole('alert')).toHaveTextContent('无法继续在云端浏览器里接管。');
    expect(screen.queryByRole('button', { name: '完成了' })).toBeNull();
    const buttons = screen.getAllByRole('button');
    expect(buttons).toHaveLength(2);
    expect(screen.getByRole('button', { name: '关闭' })).toBeEnabled();
    expect(cloudMock).toHaveBeenCalledWith('takeover.close', { transferId: 'transfer-1' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试' })); });
    expect(connection.openBrowserTakeover).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it.each([
    ['the server ends the stream', { type: 'closed', transferId: 'transfer-1' } as const],
    ['the stream fails', { type: 'error', transferId: 'transfer-1', message: 'Invalid screen frame body' } as const],
  ])('offers close and retry when %s', async (_name, event) => {
    const connection = createFakeConnection();
    await openWithFrame(connection);
    emitEvent(event);
    expect(await screen.findByRole('alert')).toHaveTextContent('无法继续在云端浏览器里接管。');
    expect(screen.getAllByRole('button').map((button) => button.getAttribute('aria-label') ?? button.textContent)).toEqual(['关闭', '重试']);
    expect(connection.cancelBrowserTakeover).toHaveBeenCalledWith(LINE, 'transfer-1');
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));
    expect(getCloudTakeoverState().open).toBe(false);
  });

  it('withdraws the offer when 「完成了」 fails', async () => {
    const connection = createFakeConnection({
      completeBrowserTakeover: vi.fn(async () => { throw new CloudRpcError(RpcErrorCode.inputFailed, 'inputFailed'); }),
    });
    await openWithFrame(connection);
    fireEvent.click(screen.getByRole('button', { name: '完成了' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('无法继续在云端浏览器里接管。');
    expect(connection.cancelBrowserTakeover).toHaveBeenCalledWith(LINE, 'transfer-1');
  });

  it('lets a withdrawal that meets a dropped connection go, and raises any other failure of it', async () => {
    const dropped = createFakeConnection({ cancelBrowserTakeover: vi.fn(async () => { throw new CloudDisconnectedError(); }) });
    await openWithFrame(dropped);
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      fireEvent.click(screen.getByRole('button', { name: '关闭' }));
      await waitFor(() => expect(dropped.cancelBrowserTakeover).toHaveBeenCalledWith(LINE, 'transfer-1'));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).not.toHaveBeenCalled();

      cleanup();
      const refused = new CloudRpcError(RpcErrorCode.invalidRequest, 'The screencast was offered to another device');
      const failing = createFakeConnection({ cancelBrowserTakeover: vi.fn(async () => { throw refused; }) });
      await openWithFrame(failing);
      fireEvent.click(screen.getByRole('button', { name: '关闭' }));
      await waitFor(() => expect(unhandled).toHaveBeenCalledWith(refused, expect.anything()));
    } finally {
      process.off('unhandledRejection', unhandled);
    }
  });

  it('says the server is offline when the connection is gone', async () => {
    const connection = createFakeConnection({
      openBrowserTakeover: vi.fn(async () => { throw new CloudDisconnectedError(); }),
    });
    renderWindow(connection);
    act(() => openCloudTakeover('conv-1'));
    expect(await screen.findByRole('alert')).toHaveTextContent('服务器没有在线');
    expect(cloudMock).not.toHaveBeenCalledWith('takeover.open', expect.anything());
  });

  it('calls browser.takeover.done, closes the stream and closes the window when clicking 「完成了」', async () => {
    const connection = createFakeConnection();
    await openWithFrame(connection);
    fireEvent.click(screen.getByRole('button', { name: '完成了' }));

    await waitFor(() => expect(connection.completeBrowserTakeover).toHaveBeenCalledWith(LINE, 'conv-1', 'transfer-1'));
    await waitFor(() => expect(getCloudTakeoverState().open).toBe(false));
    expect(cloudMock).toHaveBeenCalledWith('takeover.close', { transferId: 'transfer-1' });
    expect(listeners.size).toBe(0);
    // The server ends the stream after 「完成了」: that is no error.
    expect(screen.queryByRole('alert')).toBeNull();
    expect(connection.cancelBrowserTakeover).not.toHaveBeenCalled();
  });

  it('closing the window closes the stream, stops listening and drops the frames', async () => {
    const connection = createFakeConnection();
    await openWithFrame(connection);
    fireEvent.click(screen.getByRole('button', { name: '关闭' }));

    expect(getCloudTakeoverState().open).toBe(false);
    await waitFor(() => expect(cloudMock).toHaveBeenCalledWith('takeover.close', { transferId: 'transfer-1' }));
    expect(listeners.size).toBe(0);
    expect(revokeUrlSpy).toHaveBeenCalledWith('blob:takeover-1');
    expect(connection.sendBrowserTakeoverInput).not.toHaveBeenCalled();
    expect(connection.cancelBrowserTakeover).toHaveBeenCalledWith(LINE, 'transfer-1');
  });

  it('withdraws the offer that arrives after the window was closed, and opens no stream for it', async () => {
    type Offer = { transferId: string; kind: 'screencast'; offset: number };
    let resolveOffer!: (offer: Offer) => void;
    const offered = new Promise<Offer>((resolve) => { resolveOffer = resolve; });
    const connection = createFakeConnection({ openBrowserTakeover: vi.fn(() => offered) });
    renderWindow(connection);
    act(() => openCloudTakeover('conv-1'));
    await waitFor(() => expect(connection.openBrowserTakeover).toHaveBeenCalledWith(LINE, 'conv-1'));
    act(() => closeCloudTakeover());
    await act(async () => { resolveOffer({ transferId: 'transfer-1', kind: 'screencast', offset: 0 }); });

    expect(connection.cancelBrowserTakeover).toHaveBeenCalledWith(LINE, 'transfer-1');
    expect(cloudMock).not.toHaveBeenCalledWith('takeover.open', expect.anything());
    expect(listeners.size).toBe(0);
  });

  it('opens one stream for a conversation however often it is asked, and a new one after the window closed', async () => {
    const connection = createFakeConnection();
    await openWithFrame(connection);
    act(() => openCloudTakeover('conv-1'));
    expect(connection.openBrowserTakeover).toHaveBeenCalledTimes(1);

    act(() => closeCloudTakeover());
    await waitFor(() => expect(cloudMock).toHaveBeenCalledWith('takeover.close', { transferId: 'transfer-1' }));
    act(() => openCloudTakeover('conv-1'));
    await waitFor(() => expect(cloudMock).toHaveBeenCalledWith('takeover.open', {
      serverId: 'office',
      header: { transferId: 'transfer-2', kind: 'screencast', offset: 0 },
    }));
    expect(connection.openBrowserTakeover).toHaveBeenCalledTimes(2);
    expect(listeners.size).toBe(1);
    // A late event of the first stream changes nothing.
    emitFrame('transfer-1', frameHeader(9));
    expect(screen.queryByRole('img', { name: '云端浏览器画面' })).toBeNull();
  });

  describe('「重新登录」', () => {
    function renderRelogin(connection: ReturnType<typeof createFakeConnection>) {
      return render(
        <DesignSystemProvider>
          <CloudConnectionContext.Provider value={connection as unknown as CloudConnection}>
            <TakeoverWindow />
            <TakeoverWindow relogin />
          </CloudConnectionContext.Provider>
        </DesignSystemProvider>,
      );
    }

    it('shows the browser of the saved site, sends input to it and saves the sign-in with 「完成了」', async () => {
      const connection = createFakeConnection();
      renderRelogin(connection);
      act(() => openCloudRelogin('bank.example'));

      await waitFor(() => expect(connection.openBrowserRelogin).toHaveBeenCalledWith(LINE, 'bank.example'));
      await waitFor(() => expect(cloudMock).toHaveBeenCalledWith('takeover.open', {
        serverId: 'office',
        header: { transferId: 'relogin-1', kind: 'screencast', offset: 0 },
      }));
      // One window, named after what the person pressed; the window of a task's takeover stays closed.
      expect(screen.getAllByTestId('cloud-takeover-dialog')).toHaveLength(1);
      expect(screen.getByRole('dialog', { name: '重新登录' })).toBeInTheDocument();
      expect(screen.getByText('正在打开云端浏览器…')).toBeInTheDocument();
      expect(screen.getByText('重新登录 · 完成后点右侧「完成了」')).toBeInTheDocument();
      expect(connection.openBrowserTakeover).not.toHaveBeenCalled();

      emitFrame('relogin-1', frameHeader(1, 'https://www.bank.example/login'));
      const image = await screen.findByRole('img', { name: '云端浏览器画面' });
      fireEvent.load(image);
      expect(connection.sendBrowserReloginInput).toHaveBeenCalledWith(LINE, 'relogin-1', { kind: 'frameAck', frameId: 1 });
      expect(screen.getByTestId('takeover-origin')).toHaveTextContent(/^https:\/\/www\.bank\.example$/);

      vi.spyOn(image, 'getBoundingClientRect').mockReturnValue(rect(0, 0, 800, 600));
      fireEvent.mouseMove(image, { clientX: 10, clientY: 10 });
      expect(connection.sendBrowserReloginInput).toHaveBeenLastCalledWith(LINE, 'relogin-1', expect.objectContaining({
        kind: 'mouse', type: 'mouseMoved', frameId: 1,
      }));
      expect(connection.sendBrowserTakeoverInput).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole('button', { name: '完成了' }));
      await waitFor(() => expect(connection.completeBrowserRelogin).toHaveBeenCalledWith(LINE, 'relogin-1'));
      await waitFor(() => expect(getCloudTakeoverState()).toEqual({ open: false, conversationId: null }));
      expect(connection.completeBrowserTakeover).not.toHaveBeenCalled();
      // The browser was closed by 「完成了」: there is nothing left to withdraw.
      expect(connection.cancelBrowserTakeover).not.toHaveBeenCalled();
    });

    it('closes the browser on the server when the window is closed without 「完成了」', async () => {
      const connection = createFakeConnection();
      renderRelogin(connection);
      act(() => openCloudRelogin('bank.example'));
      await waitFor(() => expect(cloudMock).toHaveBeenCalledWith('takeover.open', expect.anything()));
      emitFrame('relogin-1', frameHeader(1, 'https://www.bank.example/login'));
      fireEvent.load(await screen.findByRole('img', { name: '云端浏览器画面' }));

      act(() => closeCloudTakeover());
      await waitFor(() => expect(connection.cancelBrowserTakeover).toHaveBeenCalledWith(LINE, 'relogin-1'));
      expect(cloudMock).toHaveBeenCalledWith('takeover.close', { transferId: 'relogin-1' });
      expect(connection.completeBrowserRelogin).not.toHaveBeenCalled();
    });

    it('closes the browser whose screen is offered after the window was closed', async () => {
      type Offer = { transferId: string; kind: 'screencast'; offset: number };
      let offer!: (value: Offer) => void;
      const offered = new Promise<Offer>((resolve) => { offer = resolve; });
      const connection = createFakeConnection({ openBrowserRelogin: vi.fn(() => offered) });
      renderRelogin(connection);
      act(() => openCloudRelogin('bank.example'));
      await waitFor(() => expect(connection.openBrowserRelogin).toHaveBeenCalledWith(LINE, 'bank.example'));
      act(() => closeCloudTakeover());
      await act(async () => { offer({ transferId: 'relogin-9', kind: 'screencast', offset: 0 }); });

      expect(connection.cancelBrowserTakeover).toHaveBeenCalledWith(LINE, 'relogin-9');
      expect(cloudMock).not.toHaveBeenCalledWith('takeover.open', expect.anything());
      expect(listeners.size).toBe(0);
    });

    it('says that the browser cannot be shown when the server opens none', async () => {
      const connection = createFakeConnection({
        openBrowserRelogin: vi.fn(async () => { throw new CloudRpcError(RpcErrorCode.alreadyHandled, 'Another sign-in browser is open'); }),
      });
      renderRelogin(connection);
      act(() => openCloudRelogin('bank.example'));

      expect(await screen.findByText('无法继续在云端浏览器里接管。')).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: '完成了' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: '关闭' }));
      await waitFor(() => expect(getCloudTakeoverState().open).toBe(false));
      expect(cloudMock).not.toHaveBeenCalledWith('takeover.open', expect.anything());
    });
  });
});

describe('TakeoverButton', () => {
  beforeEach(() => {
    setLanguage('zh-CN');
  });

  afterEach(() => {
    closeCloudTakeover();
    cleanup();
    setLanguage('system');
  });

  it.each(['login', 'verification', 'payment'] as const)('shows 「在云端浏览器里接管」 when waitingFor is %s', (waitingFor) => {
    render(
      <DesignSystemProvider>
        <TakeoverButton conversationId="conv-9" waitingFor={waitingFor} />
      </DesignSystemProvider>,
    );
    fireEvent.click(screen.getByRole('button', { name: '在云端浏览器里接管' }));
    expect(getCloudTakeoverState()).toEqual({ open: true, conversationId: 'conv-9' });
  });

  it.each(['approval', 'question', 'localStep', 'outcome', undefined, null] as const)(
    'does not render when waitingFor is %s',
    (waitingFor) => {
      render(
        <DesignSystemProvider>
          <TakeoverButton conversationId="conv-9" waitingFor={waitingFor} />
        </DesignSystemProvider>,
      );
      expect(screen.queryByRole('button', { name: '在云端浏览器里接管' })).toBeNull();
    },
  );
});
