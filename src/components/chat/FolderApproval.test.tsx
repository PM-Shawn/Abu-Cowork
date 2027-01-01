// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { DesignSystemProvider } from '@/components/ds/provider';
import { getI18n, initLanguage } from '@/i18n';
import { passSettleInterval } from '@/test/dsWindows';
import FolderApproval from './FolderApproval';

// What each control of a task's request for its folder answers. The request queue, its 60 seconds
// and the folder picker are exercised where the card is mounted (ChatView.approvals.test.tsx).
const FOLDER = '/fake/project';

function open(path?: string) {
  const calls = { onAuthorize: vi.fn(), onChooseFolder: vi.fn(), onDeny: vi.fn() };
  render(<FolderApproval path={path} {...calls} />, { wrapper: DesignSystemProvider });
  return calls;
}
const button = (name: string) => screen.getByRole('button', { name });
const buttonNames = () => screen.getAllByRole('button').map((element) => element.textContent);
const answers = (calls: ReturnType<typeof open>) => ({
  authorize: calls.onAuthorize.mock.calls.length,
  choose: calls.onChooseFolder.mock.calls.length,
  deny: calls.onDeny.mock.calls.length,
});
const NONE = { authorize: 0, choose: 0, deny: 0 };

describe('FolderApproval', () => {
  beforeEach(() => { initLanguage('zh-CN'); });
  afterEach(() => { cleanup(); initLanguage('en-US'); });

  describe('a request that names a folder', () => {
    it('shows the folder, what Abu may do and the warning, and offers no duration', () => {
      const calls = open(FOLDER);
      const words = getI18n().permission.folderSelect;
      if (!words) throw new Error('No words for the folder request');
      expect(screen.getByRole('heading', { name: '工作区访问权限' })).toBeInTheDocument();
      expect(screen.getByText('阿布需要访问此文件夹来帮你完成任务')).toBeInTheDocument();
      expect(screen.getByText(FOLDER)).toBeInTheDocument();
      expect(screen.getAllByRole('listitem').map((item) => item.textContent)).toEqual(words.authorizeCapabilities);
      expect(screen.getByRole('status')).toHaveTextContent('阿布可以读写此目录下的所有文件。请确保你信任此操作。');
      expect(buttonNames()).toEqual(['拒绝', '选择其他文件夹', '允许访问']);
      expect(screen.queryByRole('radio')).toBeNull();
      expect(answers(calls)).toEqual(NONE);
    });

    it.each([
      ['允许访问', { ...NONE, authorize: 1 }],
      ['选择其他文件夹', { ...NONE, choose: 1 }],
      ['拒绝', { ...NONE, deny: 1 }],
    ] as const)('「%s」 gives its own answer alone', async (name, expected) => {
      const calls = open(FOLDER);
      passSettleInterval();
      await userEvent.setup().click(button(name));
      expect(answers(calls)).toEqual(expected);
    });
  });

  describe('a request that names no folder', () => {
    it('asks for a folder', () => {
      const calls = open();
      expect(screen.getByRole('heading', { name: '选择工作目录' })).toBeInTheDocument();
      expect(screen.getByText('阿布需要知道在哪个文件夹里工作')).toBeInTheDocument();
      expect(screen.getByText('仅访问你选择的文件夹')).toBeInTheDocument();
      expect(buttonNames()).toEqual(['拒绝', '选择文件夹']);
      expect(answers(calls)).toEqual(NONE);
    });

    it.each([
      ['选择文件夹', { ...NONE, choose: 1 }],
      ['拒绝', { ...NONE, deny: 1 }],
    ] as const)('「%s」 gives its own answer alone', async (name, expected) => {
      const calls = open();
      passSettleInterval();
      await userEvent.setup().click(button(name));
      expect(answers(calls)).toEqual(expected);
    });
  });

  describe.each([['names a folder', FOLDER, '允许访问'], ['names no folder', undefined, '选择文件夹']] as const)('any request: %s', (_name, path, filledName) => {
    it.each([['Enter', '{Enter}'], ['Space', ' ']] as const)('opens on 「拒绝」, so %s pressed as it appears denies', async (_key, key) => {
      const calls = open(path);
      expect(button('拒绝')).toHaveFocus();
      await userEvent.setup().keyboard(key);
      expect(answers(calls)).toEqual({ ...NONE, deny: 1 });
    });

    it('is not answered by Escape', async () => {
      const calls = open(path);
      await userEvent.setup().keyboard('{Escape}');
      expect(answers(calls)).toEqual(NONE);
    });

    it('takes no press that was on its way as it appeared', () => {
      const calls = open(path);
      for (const element of screen.getAllByRole('button')) {
        fireEvent.pointerDown(element);
        fireEvent.click(element, { detail: 1 });
      }
      expect(answers(calls)).toEqual(NONE);
    });

    it('has one filled button', () => {
      open(path);
      const filled = screen.getAllByRole('button').filter((candidate) => candidate.classList.contains('bg-emphasis'));
      expect(filled.map((candidate) => candidate.textContent)).toEqual([filledName]);
    });
  });
});
