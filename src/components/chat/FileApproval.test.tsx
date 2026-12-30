// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DesignSystemProvider } from '@/components/ds/provider';
import { getI18n, initLanguage } from '@/i18n';
import { passSettleInterval } from '@/test/dsWindows';
import FileApproval from './FileApproval';

// What each control of a task's file request answers. The request queue and the stores that record
// a grant are exercised where the card is mounted (ChatView.approvals.test.tsx); the words and
// controls it shares with the grant window are covered by PermissionDialog.test.tsx too.
const FILE = '/fake/project/notes.txt';
const CONFIRM_WORDS = '确定始终允许？这将永久记住此授权。';

function open({ type = 'file-write', path = FILE }: { type?: 'file-read' | 'file-write'; path?: string } = {}) {
  const calls = { onAllow: vi.fn(), onDeny: vi.fn() };
  render(<FileApproval type={type} path={path} {...calls} />, { wrapper: DesignSystemProvider });
  return calls;
}
const card = () => screen.getByRole('group', { name: '等你确认' });
const button = (name: string) => screen.getByRole('button', { name });
const buttonNames = () => screen.getAllByRole('button').map((element) => element.textContent);
const duration = (name: string) => screen.getByRole('radio', { name });
const press = (element: HTMLElement, detail: number) => {
  fireEvent.pointerDown(element);
  fireEvent.click(element, { detail });
};

describe('FileApproval', () => {
  beforeEach(() => { initLanguage('zh-CN'); });
  afterEach(() => { cleanup(); initLanguage('en-US'); });

  it.each([['file-write', 'fileWrite'], ['file-read', 'fileRead']] as const)('takes its words from its kind: %s', (type, key) => {
    const calls = open({ type });
    const words = getI18n().permission[key];
    if (!words) throw new Error(`No words for ${key}`);
    expect(within(card()).getByRole('heading', { name: words.title })).toBeInTheDocument();
    expect(card()).toHaveAccessibleDescription(words.title);
    expect(screen.getByText(words.description)).toBeInTheDocument();
    expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(words.capabilities);
    expect(screen.getByText(words.warning)).toBeInTheDocument();
    expect(screen.getByText(FILE)).toBeInTheDocument();
    expect(buttonNames()).toEqual(['拒绝', '允许本次会话']);
    expect(calls.onAllow).not.toHaveBeenCalled();
    expect(calls.onDeny).not.toHaveBeenCalled();
  });

  it('shows a long path whole', () => {
    const long = `/fake/${'a-very-long-folder-name/'.repeat(12)}notes.txt`;
    open({ path: long });
    expect(screen.getByText(long)).toHaveClass('break-all');
    expect(screen.getByText(long)).not.toHaveClass('truncate');
  });

  it.each([
    ['仅本次', '允许本次', 'once'],
    ['本次会话', '允许本次会话', 'session'],
    ['24小时内', '允许24小时', '24h'],
  ] as const)('allows for the duration chosen: %s', async (option, label, value) => {
    const user = userEvent.setup();
    const calls = open();
    passSettleInterval();
    await user.click(duration(option));
    expect(calls.onAllow).not.toHaveBeenCalled();
    await user.click(button(label));
    expect(calls.onAllow.mock.calls).toEqual([[value]]);
    expect(calls.onDeny).not.toHaveBeenCalled();
  });

  it('denies from 「拒绝」', async () => {
    const calls = open();
    passSettleInterval();
    await userEvent.setup().click(button('拒绝'));
    expect(calls.onDeny).toHaveBeenCalledTimes(1);
    expect(calls.onAllow).not.toHaveBeenCalled();
  });

  it.each([['Enter', '{Enter}'], ['Space', ' ']] as const)('opens on 「拒绝」, so %s pressed as it appears denies', async (_name, key) => {
    const calls = open();
    expect(button('拒绝')).toHaveFocus();
    await userEvent.setup().keyboard(key);
    expect(calls.onDeny).toHaveBeenCalledTimes(1);
    expect(calls.onAllow).not.toHaveBeenCalled();
  });

  it('is not answered by Escape', async () => {
    const calls = open();
    await userEvent.setup().keyboard('{Escape}');
    expect(calls.onDeny).not.toHaveBeenCalled();
    expect(calls.onAllow).not.toHaveBeenCalled();
  });

  it('takes no press that was on its way as it appeared', () => {
    const calls = open();
    press(button('允许本次会话'), 1);
    press(button('拒绝'), 1);
    expect(calls.onAllow).not.toHaveBeenCalled();
    expect(calls.onDeny).not.toHaveBeenCalled();
  });

  describe('a grant for good', () => {
    async function askForGood() {
      const user = userEvent.setup();
      const calls = open();
      passSettleInterval();
      await user.click(duration('始终允许'));
      expect(screen.queryByText(CONFIRM_WORDS)).toBeNull();
      press(button('始终允许'), 1);
      expect(screen.getByRole('alert')).toHaveTextContent(CONFIRM_WORDS);
      expect(calls.onAllow).not.toHaveBeenCalled();
      return { user, calls };
    }

    it('asks once more, on 「取消」, with 「确认」 the one filled button', async () => {
      await askForGood();
      expect(buttonNames()).toEqual(['取消', '确认']);
      expect(button('取消')).toHaveFocus();
      expect(button('确认')).toHaveClass('bg-emphasis');
      expect(button('取消')).not.toHaveClass('bg-emphasis');
    });

    it('grants nothing with the second press of a double press; a press on 「确认」 that could be read grants', async () => {
      const { calls } = await askForGood();
      expect(card()).toHaveAttribute('data-ds-settling', '');
      press(button('确认'), 2);
      expect(calls.onAllow).not.toHaveBeenCalled();

      passSettleInterval();
      press(button('确认'), 1);
      expect(calls.onAllow.mock.calls).toEqual([['always']]);
      expect(calls.onDeny).not.toHaveBeenCalled();
    });

    it('takes the question back on Enter; the next one denies', async () => {
      const { user, calls } = await askForGood();
      await user.keyboard('{Enter}');
      expect(screen.queryByText(CONFIRM_WORDS)).toBeNull();
      expect(calls.onDeny).not.toHaveBeenCalled();
      expect(button('拒绝')).toHaveFocus();
      await user.keyboard('{Enter}');
      expect(calls.onDeny).toHaveBeenCalledTimes(1);
      expect(calls.onAllow).not.toHaveBeenCalled();
    });
  });
});
