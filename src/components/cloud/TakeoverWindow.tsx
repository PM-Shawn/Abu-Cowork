import {
  memo,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type CompositionEvent,
  type KeyboardEvent,
  type MouseEvent,
  type WheelEvent,
} from 'react';
import { RpcErrorCode } from '@abu/protocol';
import { Button } from '@/components/ds/button';
import { Dialog } from '@/components/ds/dialog';
import { InlineMessage } from '@/components/ds/inline-message';
import { Spinner } from '@/components/ds/spinner';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { TextArea } from '@/components/ds/text-area';
import {
  closeTakeoverStream,
  isConnectionLoss,
  openTakeoverStream,
  subscribeTakeoverEvents,
  type ScreencastFrameHeader,
} from '@/core/cloud/bridge';
import { CloudDisconnectedError, CloudRpcError } from '@/core/cloud/client';
import { isCurrentCloudConnection } from '@/core/cloud/currentConnection';
import type { BrowserTakeoverInput } from '@/core/cloud/connection';
import { lineOf, type DataLine } from '@/core/cloud/dataLine';
import {
  buildKeyTakeoverInput,
  closeCloudTakeover,
  getCloudTakeoverState,
  isPasteShortcut,
  modifiersFromEvent,
  mouseButtonFromDom,
  originOfUrl,
  scaleTakeoverPoint,
  subscribeCloudTakeover,
} from '@/core/cloud/takeover';
import { CloudConnectionContext } from '@/hooks/useCloudConnection';
import { useI18n } from '@/i18n';

type Failure = 'offline' | 'failed';

interface Frame {
  header: ScreencastFrameHeader;
  src: string;
}

/** What the window shows: the waiting page of a conversation's task, or a 「重新登录」 browser on a saved site. */
type Target = { conversationId: string } | { site: string };

/** One opening of the window: its page, its screen stream and how far it got. */
interface Session {
  target: Target;
  /** The server data the window was opened on; everything the window sends goes to it only. */
  line: DataLine | null;
  current(): boolean;
  transferId: string | null;
  stopped: boolean;
  completing: boolean;
}

const keyIdentity = (event: { code: string; key: string }) => event.code || event.key;

/**
 * 「在云端浏览器里接管」 (PRD S19, flow 2.3): the cloud browser's page in a window, its origin
 * and 「完成了」. Mouse, keys, input method text and pasted text go to the page, aimed at the
 * frame on screen; 「完成了」 lets the task go on. With `relogin` it is the window of 「重新登录」, mounted inside the
 * settings window so that window stays open under it: it shows a browser on a site of the saved logins, and
 * 「完成了」 saves the sign-in to that site's entry.
 */
function TakeoverWindow({ relogin = false, onFocusUnplaced }: {
  relogin?: boolean;
  /** Called once the window has gone and the control that opened it is no longer on the page (`Dialog onFocusUnplaced`). */
  onFocusUnplaced?: () => void;
}) {
  const { t, format } = useI18n();
  const connection = useContext(CloudConnectionContext);
  const state = useSyncExternalStore(subscribeCloudTakeover, getCloudTakeoverState);
  const conversationId = relogin ? null : state.conversationId;
  const site = relogin ? state.site : undefined;
  const open = state.open && (conversationId !== null || site !== undefined);
  const waitingFor = useCloudTaskStore((s) => conversationId ? s.conversations[conversationId]?.waitingFor : undefined);
  const reason = site !== undefined ? t.cloud.browserLoginRelogin
    : waitingFor === 'login' ? t.cloud.waitingLogin
    : waitingFor === 'verification' ? t.cloud.waitingVerification
    : waitingFor === 'payment' ? t.cloud.waitingPayment : null;
  const [attempt, setAttempt] = useState(0);
  const doneRef = useRef<HTMLButtonElement>(null);
  const retryRef = useRef<HTMLButtonElement>(null);

  // The latest frame is decoded while the one before it stays on screen; input names the one on screen.
  const [received, setReceived] = useState<Frame | null>(null);
  const [shown, setShown] = useState<ScreencastFrameHeader | null>(null);
  const [completing, setCompleting] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);

  const sessionRef = useRef<Session | null>(null);
  const shownRef = useRef<ScreencastFrameHeader | null>(null);
  const urlsRef = useRef<{ received: string | null; shown: string | null }>({ received: null, shown: null });
  const composingRef = useRef(false);
  const pressedKeysRef = useRef(new Set<string>());
  const imgRef = useRef<HTMLImageElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // Without a connection the offer stays on the server until it expires.
  const withdraw = useCallback((line: DataLine, transferId: string) => {
    void connection.cancelBrowserTakeover(line, transferId).catch((error: unknown) => {
      if (!isConnectionLoss(error)) throw error;
    });
  }, [connection]);

  const stop = useCallback((session: Session) => {
    if (session.stopped) return;
    session.stopped = true;
    if (session.transferId === null) return;
    void closeTakeoverStream(session.transferId);
    if (!session.completing && session.line && session.current()) withdraw(session.line, session.transferId);
  }, [withdraw]);

  const fail = useCallback((session: Session, error: unknown) => {
    if (session.stopped || sessionRef.current !== session) return;
    stop(session);
    setFailure(isConnectionLoss(error) ? 'offline' : 'failed');
  }, [stop]);

  const send = useCallback((session: Session, input: BrowserTakeoverInput) => {
    const { line, transferId } = session;
    if (session.stopped || session.completing || transferId === null) return;
    if (!line || !session.current()) return fail(session, new CloudDisconnectedError());
    const sent = 'site' in session.target
      ? connection.sendBrowserReloginInput(line, transferId, input)
      : connection.sendBrowserTakeoverInput(line, session.target.conversationId, transferId, input);
    void sent.catch((error: unknown) => {
      // Input aimed at a frame the screen has left never reached the page; the next frame goes on.
      if (error instanceof CloudRpcError && error.code === RpcErrorCode.focusChanged) return;
      if (session.completing) return;
      fail(session, error);
    });
  }, [connection, fail]);

  useEffect(() => {
    const target: Target | null = conversationId !== null ? { conversationId } : site !== undefined ? { site } : null;
    if (!open || target === null) return;
    const snapshot = connection.getSnapshot();
    const { server, revision } = snapshot;
    const line = lineOf(snapshot);
    const session: Session = {
      target, line, transferId: null, stopped: false, completing: false,
      current: () => !relogin || isCurrentCloudConnection(connection.getSnapshot(), server, revision),
    };
    sessionRef.current = session;
    shownRef.current = null;
    composingRef.current = false;
    pressedKeysRef.current.clear();
    setReceived(null);
    setShown(null);
    setCompleting(false);
    setFailure(null);
    let unsubscribe: (() => void) | null = null;

    const receive = (header: ScreencastFrameHeader, jpeg: Uint8Array) => {
      const src = URL.createObjectURL(new Blob([new Uint8Array(jpeg)], { type: 'image/jpeg' }));
      const urls = urlsRef.current;
      if (urls.received !== null && urls.received !== urls.shown) URL.revokeObjectURL(urls.received);
      urls.received = src;
      setReceived({ header, src });
    };

    const start = async () => {
      if (!line || !session.current()) throw new CloudDisconnectedError();
      const offer = 'site' in target
        ? await connection.openBrowserRelogin(line, target.site)
        : await connection.openBrowserTakeover(line, target.conversationId);
      if (!session.current()) throw new CloudDisconnectedError();
      if (session.stopped) {
        withdraw(line, offer.transferId);
        return;
      }
      session.transferId = offer.transferId;
      unsubscribe = subscribeTakeoverEvents((event) => {
        if (event.transferId !== offer.transferId || session.stopped) return;
        if (event.type === 'frame') {
          receive(event.header, event.jpeg);
          return;
        }
        // 「完成了」 ends the stream on the server.
        if (session.completing) return;
        fail(session, new Error(event.type === 'error' ? event.message : 'The screen stream ended'));
      });
      await openTakeoverStream(line.serverId, offer);
    };
    void start().catch((error: unknown) => fail(session, error));

    return () => {
      unsubscribe?.();
      stop(session);
      if (sessionRef.current === session) sessionRef.current = null;
      shownRef.current = null;
      const urls = urlsRef.current;
      if (urls.received !== null) URL.revokeObjectURL(urls.received);
      if (urls.shown !== null && urls.shown !== urls.received) URL.revokeObjectURL(urls.shown);
      urlsRef.current = { received: null, shown: null };
    };
  }, [open, conversationId, site, connection, fail, stop, withdraw, attempt, relogin]);

  useEffect(() => {
    if (!open) return;
    if (failure) retryRef.current?.focus();
    else if (attempt > 0 && !shown) doneRef.current?.closest<HTMLElement>('[role="dialog"]')?.focus();
  }, [open, failure, attempt, shown]);

  // A frame is confirmed once it is on screen, and from then on input names it.
  const showFrame = (frame: Frame) => {
    const session = sessionRef.current;
    const urls = urlsRef.current;
    if (!session || session.stopped || urls.received !== frame.src) return;
    if (urls.shown !== null && urls.shown !== frame.src) URL.revokeObjectURL(urls.shown);
    urls.shown = frame.src;
    shownRef.current = frame.header;
    setShown(frame.header);
    send(session, { kind: 'frameAck', frameId: frame.header.frameId });
  };

  const handleDone = async () => {
    const session = sessionRef.current;
    if (!session || session.stopped || session.completing || session.transferId === null || !shownRef.current) return;
    const { line } = session;
    if (!line || !session.current()) return fail(session, new CloudDisconnectedError());
    session.completing = true;
    setCompleting(true);
    try {
      if ('site' in session.target) await connection.completeBrowserRelogin(line, session.transferId);
      else await connection.completeBrowserTakeover(line, session.target.conversationId, session.transferId);
    } catch (error: unknown) {
      session.completing = false;
      setCompleting(false);
      fail(session, error);
      return;
    }
    if (sessionRef.current === session) closeCloudTakeover();
  };

  const sendToPage = (input: BrowserTakeoverInput) => {
    const session = sessionRef.current;
    if (session) send(session, input);
  };

  const pointFromMouse = (event: MouseEvent<HTMLImageElement>) => {
    const current = shownRef.current;
    const element = imgRef.current;
    if (!current || !element) return null;
    const point = scaleTakeoverPoint(
      event.clientX,
      event.clientY,
      element.getBoundingClientRect(),
      { width: current.width, height: current.height },
    );
    return point && { frameId: current.frameId, ...point };
  };

  const sendMouse = (event: MouseEvent<HTMLImageElement>, type: 'mousePressed' | 'mouseReleased' | 'mouseMoved') => {
    const target = pointFromMouse(event);
    if (!target) return;
    const modifiers = modifiersFromEvent(event);
    sendToPage({
      kind: 'mouse',
      frameId: target.frameId,
      type,
      x: target.x,
      y: target.y,
      button: type === 'mouseMoved' ? 'none' : mouseButtonFromDom(event.button),
      buttons: Math.max(0, event.buttons),
      ...(type === 'mouseMoved' ? {} : { clickCount: Math.max(1, event.detail) }),
      ...(modifiers > 0 ? { modifiers } : {}),
    });
  };

  const handleMouseDown = (event: MouseEvent<HTMLImageElement>) => {
    event.preventDefault();
    inputRef.current?.focus({ preventScroll: true });
    sendMouse(event, 'mousePressed');
  };

  const handleWheel = (event: WheelEvent<HTMLImageElement>) => {
    const target = pointFromMouse(event);
    if (!target) return;
    const modifiers = modifiersFromEvent(event);
    sendToPage({
      kind: 'mouse',
      frameId: target.frameId,
      type: 'mouseWheel',
      x: target.x,
      y: target.y,
      deltaX: event.deltaX,
      deltaY: event.deltaY,
      ...(modifiers > 0 ? { modifiers } : {}),
    });
  };

  // Keys pressed for an input method, or for the paste shortcut, stay here.
  const keepsKey = (event: KeyboardEvent<HTMLTextAreaElement>) =>
    composingRef.current
    || event.nativeEvent.isComposing
    || event.key === 'Process'
    || event.keyCode === 229
    || event.key === 'Escape'
    || event.key === 'Tab'
    || event.key === 'F6'
    || isPasteShortcut(event);

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const current = shownRef.current;
    if (keepsKey(event) || !current) return;
    const input = buildKeyTakeoverInput(current.frameId, 'keyDown', event);
    if (!input) return;
    event.preventDefault();
    pressedKeysRef.current.add(keyIdentity(event));
    sendToPage(input);
  };

  // A key whose press went to the page sends its release; any other release stays here.
  const handleKeyUp = (event: KeyboardEvent<HTMLDivElement>) => {
    const current = shownRef.current;
    if (!current || !pressedKeysRef.current.delete(keyIdentity(event))) return;
    const input = buildKeyTakeoverInput(current.frameId, 'keyUp', event);
    if (!input) return;
    event.preventDefault();
    sendToPage(input);
  };

  const handleCompositionEnd = (event: CompositionEvent<HTMLTextAreaElement>) => {
    composingRef.current = false;
    const text = event.data || event.currentTarget.value;
    event.currentTarget.value = '';
    const current = shownRef.current;
    if (!current || text.length === 0) return;
    sendToPage({ kind: 'text', frameId: current.frameId, text });
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    event.preventDefault();
    const text = event.clipboardData.getData('text/plain');
    event.currentTarget.value = '';
    const current = shownRef.current;
    if (!current || text.length === 0) return;
    sendToPage({ kind: 'text', frameId: current.frameId, text });
  };

  const switchFocus = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'F6' || !shown || failure || composingRef.current) return;
    event.preventDefault();
    if (event.repeat) return;
    const next = event.target === inputRef.current ? doneRef.current : inputRef.current;
    next?.focus({ focusVisible: true });
  };

  return (
    <div className="contents" onKeyDown={switchFocus} onKeyUp={handleKeyUp}>
    <Dialog
      open={open}
      onOpenChange={(next) => { if (!next) closeCloudTakeover(); }}
      onFocusUnplaced={onFocusUnplaced}
      size="viewer"
      title={site !== undefined ? t.cloud.browserLoginRelogin : t.cloud.takeoverAction}
      titleHidden
      closeButton={failure === null}
      busy={completing}
      contentProps={{ 'data-testid': 'cloud-takeover-dialog' }}
      header={failure === null ? (
        <div className="flex min-h-13 items-center justify-between gap-3 border-b border-separator px-4 pr-12">
          <div className="min-w-0 flex-1 text-ui-sm">
            {reason && <div className="text-label">{format(t.cloud.takeoverHint, { reason })}</div>}
            <div className="truncate font-code text-label-secondary" data-testid="takeover-origin">
              {shown ? originOfUrl(shown.url) : ''}
            </div>
          </div>
          <Button
            ref={doneRef}
            title={shown ? t.cloud.takeoverSwitchFocus : t.cloud.takeoverDonePending}
            size="sm"
            variant="primary"
            disabled={!shown}
            busy={completing}
            onClick={() => void handleDone()}
          >
            {t.cloud.takeoverDone}
          </Button>
        </div>
      ) : undefined}
    >
      {failure !== null ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-4 p-6">
          <div className="w-full max-w-md">
            <InlineMessage tone="danger">{failure === 'offline' ? t.cloud.serverOffline : t.cloud.takeoverFailed}</InlineMessage>
          </div>
          <div className="flex gap-2">
            <Button variant="secondary" onClick={closeCloudTakeover}>{t.common.close}</Button>
            <Button ref={retryRef} variant="primary" onClick={() => setAttempt((value) => value + 1)}>{t.common.retry}</Button>
          </div>
        </div>
      ) : (
        <div className="relative flex min-h-0 flex-1 items-center justify-center overflow-hidden bg-desk p-4">
          {!shown && <div className="absolute">
            <Spinner label={site !== undefined ? t.cloud.reloginLoading : t.cloud.takeoverLoading} />
          </div>}
          {received && (
            <>
              <img
                ref={imgRef}
                src={received.src}
                alt={t.cloud.takeoverScreenAlt}
                draggable={false}
                className="max-h-full max-w-full select-none rounded-control object-contain shadow-panel"
                onLoad={() => showFrame(received)}
                onError={() => { if (sessionRef.current) fail(sessionRef.current, new Error('A screen frame could not be decoded')); }}
                // A press that leaves the image keeps reaching it until the button is released (a slider check).
                onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)}
                onMouseDown={handleMouseDown}
                onMouseUp={(event) => { event.preventDefault(); sendMouse(event, 'mouseReleased'); }}
                onMouseMove={(event) => sendMouse(event, 'mouseMoved')}
                onWheel={handleWheel}
                onContextMenu={(event) => event.preventDefault()}
              />
              <TextArea
                ref={inputRef}
                bare
                rows={1}
                aria-label={t.cloud.takeoverInputLabel}
                autoComplete="off"
                spellCheck={false}
                className="sr-only"
                onKeyDown={handleKeyDown}
                onCompositionStart={() => { composingRef.current = true; }}
                onCompositionEnd={handleCompositionEnd}
                onPaste={handlePaste}
                onChange={(event) => {
                  if (!composingRef.current) event.currentTarget.value = '';
                }}
              />
            </>
          )}
        </div>
      )}
    </Dialog>
    </div>
  );
}

export default memo(TakeoverWindow);
