// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { Button } from '@/components/ds/button';
import { DesignSystemProvider } from '@/components/ds/provider';
import { initLanguage } from '@/i18n';
import { usePreviewStore } from '@/stores/previewStore';
import { useToastStore } from '@/stores/toastStore';
import { passSettleInterval } from '@/test/dsWindows';
import { ApprovalCard, ApprovalDetails } from './ApprovalCard';

// The card itself: where the focus goes, when its buttons take a press, and what covers it. What
// the buttons of each kind of request answer is covered beside that kind.
const onRefuse = vi.fn();

function Card({ offline = false, step = 0, announce }: {
  offline?: boolean;
  step?: number;
  announce?: (question: { header: string; question: string } | null) => void;
}) {
  return (
    <ApprovalCard name="Waiting" title="Run this?" titleId="title" description="rm notes.txt" settleKey={step} offline={offline} announce={announce}>
      <ApprovalDetails titleId="title"><p>rm notes.txt</p></ApprovalDetails>
      <Button data-approval-cancel="" disabled={offline} onClick={onRefuse}>Refuse</Button>
      <Button disabled={offline}>Allow</Button>
    </ApprovalCard>
  );
}
const show = (props: Parameters<typeof Card>[0] = {}) => render(<Card {...props} />, { wrapper: DesignSystemProvider });
const card = () => screen.getByRole('group', { name: 'Waiting' });
const refuse = () => screen.getByRole('button', { name: 'Refuse' });
const notices = () => useToastStore.getState().toasts.map((toast) => toast.title);
const press = () => {
  fireEvent.pointerDown(refuse());
  fireEvent.click(refuse(), { detail: 1 });
};

describe('ApprovalCard', () => {
  beforeEach(() => {
    initLanguage('zh-CN');
    onRefuse.mockReset();
    useToastStore.setState({ toasts: [] });
    usePreviewStore.setState({ dsModalOpen: false });
  });
  afterEach(() => {
    cleanup();
    useToastStore.setState({ toasts: [] });
    usePreviewStore.setState({ dsModalOpen: false, previewFullscreen: false });
    initLanguage('en-US');
  });

  it('is a group described by its title that opens on its refusing button, with no notice', () => {
    const announce = vi.fn();
    show({ announce });
    expect(card()).toHaveAccessibleDescription('Run this?');
    expect(refuse()).toHaveFocus();
    expect(announce).not.toHaveBeenCalled();
    expect(notices()).toEqual([]);
  });

  it('holds presses again when a button changes its meaning', () => {
    const view = show();
    press();
    expect(onRefuse).not.toHaveBeenCalled();
    passSettleInterval();
    press();
    expect(onRefuse).toHaveBeenCalledTimes(1);

    view.rerender(<Card step={1} />);
    press();
    expect(onRefuse).toHaveBeenCalledTimes(1);
    passSettleInterval();
    press();
    expect(onRefuse).toHaveBeenCalledTimes(2);
  });

  it('gives one notice when a window covers it as it arrives, and holds presses again once uncovered', () => {
    usePreviewStore.setState({ dsModalOpen: true });
    const view = render(<Card />);
    expect(notices()).toHaveLength(1);
    view.rerender(<Card />);
    expect(notices()).toHaveLength(1);

    passSettleInterval();
    act(() => { usePreviewStore.setState({ dsModalOpen: false }); });
    press();
    expect(onRefuse).not.toHaveBeenCalled();
    passSettleInterval();
    press();
    expect(onRefuse).toHaveBeenCalledTimes(1);
    expect(notices()).toHaveLength(1);
  });

  it('gives one notice under a fullscreen preview and takes no focus it could not show', () => {
    usePreviewStore.setState({ previewFullscreen: true });
    render(<Card />);
    expect(notices()).toHaveLength(1);
    expect(card()).not.toContainElement(document.activeElement as HTMLElement);

    passSettleInterval();
    act(() => { usePreviewStore.setState({ previewFullscreen: false }); });
    press();
    expect(onRefuse).not.toHaveBeenCalled();
    passSettleInterval();
    press();
    expect(onRefuse).toHaveBeenCalledTimes(1);
    expect(notices()).toHaveLength(1);
  });

  it('gives no notice for a window opened after it arrived', () => {
    show();
    act(() => { usePreviewStore.setState({ dsModalOpen: true }); });
    expect(notices()).toEqual([]);
  });

  it('holds the focus while its buttons cannot answer and hands it back to the refusing one', () => {
    const view = show();
    view.rerender(<Card offline />);
    expect(card()).toHaveFocus();
    view.rerender(<Card />);
    expect(refuse()).toHaveFocus();
  });

  it('takes the focus itself when it arrives with buttons that cannot answer', () => {
    show({ offline: true });
    expect(card()).toHaveFocus();
  });

  it('leaves the focus with a window and announces its words, taken back when it leaves', () => {
    const announce = vi.fn();
    const page = (shown: boolean) => (
      <>
        <div data-ds-layer=""><Button>In the window</Button></div>
        {shown && <Card announce={announce} />}
      </>
    );
    const view = render(page(false));
    screen.getByRole('button', { name: 'In the window' }).focus();
    view.rerender(page(true));
    expect(screen.getByRole('button', { name: 'In the window' })).toHaveFocus();
    expect(announce.mock.calls).toEqual([[{ header: 'Run this?', question: 'rm notes.txt' }]]);

    view.rerender(page(false));
    expect(announce).toHaveBeenLastCalledWith(null);
  });

  it('makes the details a Tab stop named by the title only when they scroll', () => {
    const height = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(400);
    try {
      const view = show();
      expect(screen.getByRole('group', { name: 'Run this?' })).toHaveAttribute('tabindex', '0');
      view.unmount();
      height.mockReturnValue(0);
      show();
      expect(screen.queryByRole('group', { name: 'Run this?' })).toBeNull();
    } finally {
      height.mockRestore();
    }
  });
});
