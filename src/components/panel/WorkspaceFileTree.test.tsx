// @vitest-environment happy-dom
/// <reference types="@testing-library/jest-dom" />
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent, { type UserEvent } from '@testing-library/user-event';
import type { ComponentProps } from 'react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { open as openFileDialog } from '@tauri-apps/plugin-dialog';
import { copyFile, exists, mkdir, rename, writeTextFile } from '@tauri-apps/plugin-fs';
import { revealItemInDir } from '@tauri-apps/plugin-opener';
import { DesignSystemProvider } from '@/components/ds/provider';
import type { UseWorkspaceTreeResult, WorkspaceTreeEntry } from '@/hooks/useWorkspaceTree';
import { initLanguage } from '@/i18n';
import enUS from '@/i18n/locales/en-US';
import { useChatStore } from '@/stores/chatStore';
import { usePreviewStore } from '@/stores/previewStore';
import { useToastStore } from '@/stores/toastStore';
import { useWorkspaceStore } from '@/stores/workspaceStore';
import { passSettleInterval } from '@/test/dsWindows';
import WorkspaceFileTree from './WorkspaceFileTree';

// The tree state the mocked hook hands to the component; tests change it to play the
// part of the file watcher (a refresh, a file that went away, an expanded folder).
const tree = vi.hoisted(() => {
  const listeners = new Set<() => void>();
  let state: unknown = null;
  return {
    get: () => state,
    set: (next: unknown) => {
      state = next;
      listeners.forEach((listener) => listener());
    },
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
});

vi.mock('@/hooks/useWorkspaceTree', async () => {
  const { useSyncExternalStore } = await import('react');
  return { useWorkspaceTree: () => useSyncExternalStore(tree.subscribe, tree.get) };
});

// The global setup mock has no `revealItemInDir`.
vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
  openPath: vi.fn().mockResolvedValue(undefined),
  revealItemInDir: vi.fn().mockResolvedValue(undefined),
}));

// What the tree's menus were given, to drive a menu the way Radix does when it is opened
// again before its close hook ran (happy-dom has no animations), plus the renders of each
// row, the right-click menus that are mounted and the close hooks that have run.
const FOLDER_MENU = vi.hoisted(() => 'folder menu');
const ROW_MENU = vi.hoisted(() => 'row menu');
const rowMenus = vi.hoisted(() => ({
  renders: [] as string[],
  instances: new Set<string>(),
  closeHooks: [] as string[],
  closeHooksSeen: new Map<string, number>(),
  folderMenuRenders: { count: 0 },
  fieldsRendered: [] as string[],
  rowMenuOpenChange: { current: undefined as ((open: boolean) => void) | undefined },
  itemSelect: new Map<string, ((event: Event) => void) | undefined>(),
}));

vi.mock('@/components/ds/context-menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ds/context-menu')>();
  const { useId } = await import('react');
  return {
    ...actual,
    ContextMenu: (props: ComponentProps<typeof actual.ContextMenu>) => {
      rowMenus.instances.add(useId());
      rowMenus.rowMenuOpenChange.current = props.onOpenChange;
      return actual.ContextMenu({
        ...props,
        onCloseAutoFocus: (event) => {
          props.onCloseAutoFocus?.(event);
          rowMenus.closeHooks.push(ROW_MENU);
        },
      });
    },
  };
});

// Counts the renders of each row: a row is the only button that carries a path as its hint.
vi.mock('@/components/ds/pressable', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ds/pressable')>();
  return {
    ...actual,
    Pressable: (props: ComponentProps<typeof actual.Pressable>) => {
      if (props.title) rowMenus.renders.push(props.title);
      return actual.Pressable(props);
    },
  };
});

// Records every name field the tree renders, by its placeholder.
vi.mock('@/components/ds/text-field', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ds/text-field')>();
  return {
    ...actual,
    TextField: (props: ComponentProps<typeof actual.TextField>) => {
      rowMenus.fieldsRendered.push(props.placeholder ?? '');
      return actual.TextField(props);
    },
  };
});

vi.mock('@/components/ds/menu', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/components/ds/menu')>();
  return {
    ...actual,
    Menu: (props: ComponentProps<typeof actual.Menu>) => {
      rowMenus.folderMenuRenders.count += 1;
      return actual.Menu({
        ...props,
        onCloseAutoFocus: (event) => {
          props.onCloseAutoFocus?.(event);
          rowMenus.closeHooks.push(FOLDER_MENU);
        },
      });
    },
    MenuItem: (props: ComponentProps<typeof actual.MenuItem>) => {
      if (typeof props.children === 'string') rowMenus.itemSelect.set(props.children, props.onSelect);
      return actual.MenuItem(props);
    },
  };
});

const ROOT = '/work/site';
const DOCS: WorkspaceTreeEntry = { name: 'docs', path: '/work/site/docs', isDirectory: true, isSymlink: false };
const NOTES: WorkspaceTreeEntry = { name: 'notes.md', path: '/work/site/notes.md', isDirectory: false, isSymlink: false };
const PLAN: WorkspaceTreeEntry = { name: 'plan.md', path: '/work/site/plan.md', isDirectory: false, isSymlink: false };
const GUIDE: WorkspaceTreeEntry = { name: 'guide.md', path: '/work/site/docs/guide.md', isDirectory: false, isSymlink: false };
const copy = enUS.panel.fileTree;

const refresh = vi.fn();
const toggleExpand = vi.fn((path: string) => {
  const current = tree.get() as UseWorkspaceTreeResult;
  const expandedPaths = new Set(current.expandedPaths);
  if (!expandedPaths.delete(path)) expandedPaths.add(path);
  tree.set({ ...current, expandedPaths });
});
const openPreview = vi.fn();
const closePreviewTabsForPath = vi.fn();
const retargetPreviewPath = vi.fn();
const addPendingAttachment = vi.fn();

function setTree(overrides: Partial<UseWorkspaceTreeResult> = {}) {
  tree.set({
    rootPath: ROOT,
    rootEntries: [DOCS, NOTES, PLAN],
    isRootLoading: false,
    rootError: null,
    rootMissing: false,
    childrenByPath: new Map(),
    expandedPaths: new Set(),
    loadingPaths: new Set(),
    errorsByPath: new Map(),
    toggleExpand,
    refresh,
    ...overrides,
  } satisfies UseWorkspaceTreeResult);
}

function patchTree(overrides: Partial<UseWorkspaceTreeResult>) {
  act(() => tree.set({ ...(tree.get() as UseWorkspaceTreeResult), ...overrides }));
}

const onSelectWorkspace = vi.fn();
const onSwitchFolder = vi.fn();
const folderNeedsAccess = vi.fn((_path: string) => false);
// The folders the workspace folder's menu lists beside the one in view.
const OTHER = '/work/other';

function renderTree() {
  return render(
    <DesignSystemProvider>
      <WorkspaceFileTree onSelectWorkspace={onSelectWorkspace} onSwitchFolder={onSwitchFolder} folderNeedsAccess={folderNeedsAccess} />
    </DesignSystemProvider>,
  );
}

// Every row carries its full path as the native hint.
function row(entry: WorkspaceTreeEntry) {
  return screen.getByTitle(entry.path);
}

async function chooseFromRowMenu(user: UserEvent, entry: WorkspaceTreeEntry, label: string) {
  fireEvent.contextMenu(row(entry));
  await user.click(await screen.findByText(label));
}

function menuItemNames() {
  return within(screen.getByRole('menu')).getAllByRole('menuitem').map((item) => item.textContent);
}

// The 「更多操作」 button of the workspace folder's own row.
async function chooseFromFolderMenu(user: UserEvent, label: string) {
  await user.click(screen.getByRole('button', { name: copy.moreActions }));
  await user.click(await screen.findByRole('menuitem', { name: label }));
}

// Waits until a close hook of a menu (ROW_MENU or FOLDER_MENU) has run since the last
// call for that menu, and whatever it started has rendered.
async function closeHookRan(menu: string) {
  const seen = rowMenus.closeHooksSeen.get(menu) ?? 0;
  const count = () => rowMenus.closeHooks.filter((name) => name === menu).length;
  await waitFor(() => expect(count()).toBeGreaterThan(seen));
  rowMenus.closeHooksSeen.set(menu, count());
  await act(async () => {});
}

function toasts() {
  return useToastStore.getState().toasts.map(({ type, title, message }) => ({ type, title, message }));
}

beforeAll(() => {
  // happy-dom has no pointer capture or scrollIntoView; Radix menus call them.
  HTMLElement.prototype.setPointerCapture ??= () => {};
  HTMLElement.prototype.releasePointerCapture ??= () => {};
  HTMLElement.prototype.hasPointerCapture ??= () => false;
  HTMLElement.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  initLanguage('en-US');
  setTree();
  refresh.mockClear();
  toggleExpand.mockClear();
  openPreview.mockClear();
  closePreviewTabsForPath.mockClear();
  retargetPreviewPath.mockClear();
  addPendingAttachment.mockClear();
  vi.mocked(invoke).mockReset().mockResolvedValue(undefined);
  vi.mocked(exists).mockReset().mockResolvedValue(false);
  vi.mocked(rename).mockReset().mockResolvedValue(undefined);
  vi.mocked(mkdir).mockReset().mockResolvedValue(undefined);
  vi.mocked(writeTextFile).mockReset().mockResolvedValue(undefined);
  vi.mocked(copyFile).mockReset().mockResolvedValue(undefined);
  vi.mocked(openFileDialog).mockReset().mockResolvedValue(null);
  vi.mocked(revealItemInDir).mockReset().mockResolvedValue(undefined);
  usePreviewStore.setState({ previewFilePath: null, openPreview, closePreviewTabsForPath, retargetPreviewPath });
  useChatStore.setState({ activeConversationId: null, addPendingAttachment });
  useToastStore.setState({ toasts: [] });
  useWorkspaceStore.setState({ currentPath: ROOT, recentPaths: [ROOT, OTHER] });
  onSelectWorkspace.mockClear();
  onSwitchFolder.mockClear();
  folderNeedsAccess.mockReset().mockReturnValue(false);
  rowMenus.renders.length = 0;
  rowMenus.instances.clear();
  rowMenus.closeHooks.length = 0;
  rowMenus.closeHooksSeen.clear();
  rowMenus.folderMenuRenders.count = 0;
  rowMenus.fieldsRendered.length = 0;
  rowMenus.rowMenuOpenChange.current = undefined;
  rowMenus.itemSelect.clear();
});

afterEach(() => cleanup());

// What the tree does to the disk, and when. These tests find every control by its words.
describe('WorkspaceFileTree file operations', () => {
  describe('delete', () => {
    it('asks first and moves nothing when the answer is Cancel', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.delete);

      expect(await screen.findByText(copy.confirmDelete)).toBeInTheDocument();
      expect(invoke).not.toHaveBeenCalledWith('move_to_trash', expect.anything());

      // The question takes no pointer press for a moment after it appears: it has been read. The
      // same goes for every press on its buttons in this file.
      passSettleInterval();
      await user.click(screen.getByRole('button', { name: 'Cancel' }));

      await waitFor(() => expect(screen.queryByText(copy.confirmDelete)).not.toBeInTheDocument());
      expect(invoke).not.toHaveBeenCalledWith('move_to_trash', expect.anything());
      expect(closePreviewTabsForPath).not.toHaveBeenCalled();
      expect(row(NOTES)).toBeInTheDocument();
    });

    it('moves nothing when the question is dismissed with Escape', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.delete);
      await screen.findByText(copy.confirmDelete);
      await user.keyboard('{Escape}');

      await waitFor(() => expect(screen.queryByText(copy.confirmDelete)).not.toBeInTheDocument());
      expect(invoke).not.toHaveBeenCalled();
    });

    it('moves exactly the chosen file to the trash once the answer is yes', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.delete);
      await screen.findByText(copy.confirmDelete);
      passSettleInterval();
      await user.click(screen.getByRole('button', { name: copy.moveToTrash }));

      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
      expect(invoke).toHaveBeenCalledWith('move_to_trash', { path: NOTES.path });
      await waitFor(() => expect(closePreviewTabsForPath).toHaveBeenCalledWith(NOTES.path));
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(toasts()).toEqual([]);
    });

    it('moves a whole folder by its own path', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, DOCS, copy.delete);
      await screen.findByText(copy.confirmDelete);
      passSettleInterval();
      await user.click(screen.getByRole('button', { name: copy.moveToTrash }));

      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
      expect(invoke).toHaveBeenCalledWith('move_to_trash', { path: DOCS.path });
    });

    it.each([
      ['a path outside the workspace', '/elsewhere/outside.txt'],
      ['a sibling folder that shares the workspace prefix', '/work/site-other/file.txt'],
      ['the workspace folder itself', '/work/site'],
      ['the workspace folder with a trailing slash', '/work/site/'],
    ])('refuses %s', async (_label, path) => {
      const user = userEvent.setup();
      const stray: WorkspaceTreeEntry = { name: 'stray', path, isDirectory: false, isSymlink: false };
      setTree({ rootEntries: [stray] });
      renderTree();

      await chooseFromRowMenu(user, stray, copy.delete);
      await screen.findByText(copy.confirmDelete);
      passSettleInterval();
      await user.click(screen.getByRole('button', { name: copy.moveToTrash }));

      await waitFor(() => expect(toasts()).toEqual([{ type: 'error', title: copy.deleteFailed, message: copy.invalidName }]));
      expect(invoke).not.toHaveBeenCalled();
      expect(closePreviewTabsForPath).not.toHaveBeenCalled();
    });

    // The guard belongs to the workspace the tree shows when the answer arrives.
    it('refuses when the workspace changed while the question was open', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.delete);
      await screen.findByText(copy.confirmDelete);
      patchTree({ rootPath: '/work/other' });
      passSettleInterval();
      await user.click(screen.getByRole('button', { name: copy.moveToTrash }));

      await waitFor(() => expect(toasts()).toEqual([{ type: 'error', title: copy.deleteFailed, message: copy.invalidName }]));
      expect(invoke).not.toHaveBeenCalled();
      expect(closePreviewTabsForPath).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    });

    it('refuses when the tree has gone while the question was open', async () => {
      const user = userEvent.setup();
      const view = renderTree();

      fireEvent.contextMenu(row(NOTES));
      await user.click(screen.getByRole('menuitem', { name: copy.delete }));
      await screen.findByRole('alertdialog');
      view.rerender(<DesignSystemProvider>{null}</DesignSystemProvider>);
      passSettleInterval();
      await user.click(screen.getByRole('button', { name: copy.moveToTrash }));

      await waitFor(() => expect(toasts()).toEqual([{ type: 'error', title: copy.deleteFailed, message: copy.invalidName }]));
      expect(invoke).not.toHaveBeenCalled();
    });

    it('passes a Windows path through untouched when it is inside the workspace', async () => {
      const user = userEvent.setup();
      const file: WorkspaceTreeEntry = { name: 'a.txt', path: 'C:\\work\\site\\a.txt', isDirectory: false, isSymlink: false };
      setTree({ rootPath: 'C:\\work\\site', rootEntries: [file] });
      renderTree();

      await chooseFromRowMenu(user, file, copy.delete);
      await screen.findByText(copy.confirmDelete);
      passSettleInterval();
      await user.click(screen.getByRole('button', { name: copy.moveToTrash }));

      await waitFor(() => expect(invoke).toHaveBeenCalledWith('move_to_trash', { path: 'C:\\work\\site\\a.txt' }));
    });

    it('reports a failed move and keeps the preview tabs', async () => {
      const user = userEvent.setup();
      vi.mocked(invoke).mockRejectedValue(new Error('trash is unavailable'));
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.delete);
      await screen.findByText(copy.confirmDelete);
      passSettleInterval();
      await user.click(screen.getByRole('button', { name: copy.moveToTrash }));

      await waitFor(() => expect(toasts()).toEqual([{ type: 'error', title: copy.deleteFailed, message: 'trash is unavailable' }]));
      expect(closePreviewTabsForPath).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    });
  });

  describe('rename', () => {
    it('renames on Enter, with the name trimmed, and follows the open previews', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.rename);
      const field = await screen.findByRole('textbox');
      expect(field).toHaveValue('notes.md');
      await user.clear(field);
      await user.type(field, '  minutes.md {Enter}');

      await waitFor(() => expect(rename).toHaveBeenCalledTimes(1));
      expect(rename).toHaveBeenCalledWith(NOTES.path, '/work/site/minutes.md');
      await waitFor(() => expect(retargetPreviewPath).toHaveBeenCalledWith(NOTES.path, '/work/site/minutes.md'));
      expect(refresh).toHaveBeenCalledTimes(1);
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    });

    it('renames a file in a folder inside that folder', async () => {
      const user = userEvent.setup();
      setTree({ expandedPaths: new Set([DOCS.path]), childrenByPath: new Map([[DOCS.path, [GUIDE]]]) });
      renderTree();

      await chooseFromRowMenu(user, GUIDE, copy.rename);
      const field = await screen.findByRole('textbox');
      await user.clear(field);
      await user.type(field, 'manual.md{Enter}');

      await waitFor(() => expect(rename).toHaveBeenCalledWith(GUIDE.path, '/work/site/docs/manual.md'));
    });

    it('leaves the file alone on Escape', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.rename);
      const field = await screen.findByRole('textbox');
      await user.clear(field);
      await user.type(field, 'minutes.md{Escape}');

      await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
      expect(rename).not.toHaveBeenCalled();
      expect(row(NOTES)).toHaveTextContent('notes.md');
      expect(toasts()).toEqual([]);
    });

    it('does nothing for an unchanged name', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.rename);
      await user.type(await screen.findByRole('textbox'), '{Enter}');

      await waitFor(() => expect(screen.queryByRole('textbox')).not.toBeInTheDocument());
      expect(rename).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
      expect(toasts()).toEqual([]);
    });

    it.each([
      ['an empty name', ''],
      ['a name of spaces', '   '],
      ['a name with a slash', 'a/b.md'],
    ])('rejects %s', async (_label, name) => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.rename);
      const field = await screen.findByRole('textbox');
      await user.clear(field);
      if (name) await user.type(field, name);
      await user.keyboard('{Enter}');

      await waitFor(() => expect(toasts()).toEqual([{ type: 'error', title: copy.renameFailed, message: copy.invalidName }]));
      expect(rename).not.toHaveBeenCalled();
    });

    it('commits once when the field loses focus, and not again after Enter', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.rename);
      const field = await screen.findByRole('textbox');
      await user.clear(field);
      await user.type(field, 'minutes.md');
      fireEvent.blur(field);

      await waitFor(() => expect(rename).toHaveBeenCalledTimes(1));
      expect(rename).toHaveBeenCalledWith(NOTES.path, '/work/site/minutes.md');

      vi.mocked(rename).mockClear();
      await chooseFromRowMenu(user, PLAN, copy.rename);
      const second = await screen.findByRole('textbox');
      await user.clear(second);
      await user.type(second, 'roadmap.md');
      // Enter and the blur that follows it land before the field has gone.
      act(() => {
        fireEvent.keyDown(second, { key: 'Enter' });
        fireEvent.blur(second);
      });

      await waitFor(() => expect(rename).toHaveBeenCalledTimes(1));
      expect(rename).toHaveBeenCalledWith(PLAN.path, '/work/site/roadmap.md');
    });

    // The field has no input-method guard: Enter that confirms a composition also commits.
    it('commits on Enter while an input method is composing', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.rename);
      const field = await screen.findByRole('textbox');
      await user.clear(field);
      await user.type(field, 'minutes.md');
      fireEvent.keyDown(field, { key: 'Enter', isComposing: true, keyCode: 229 });

      await waitFor(() => expect(rename).toHaveBeenCalledWith(NOTES.path, '/work/site/minutes.md'));
    });

    it('reports a failed rename', async () => {
      const user = userEvent.setup();
      vi.mocked(rename).mockRejectedValue(new Error('name is taken'));
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.rename);
      const field = await screen.findByRole('textbox');
      await user.clear(field);
      await user.type(field, 'minutes.md{Enter}');

      await waitFor(() => expect(toasts()).toEqual([{ type: 'error', title: copy.renameFailed, message: 'name is taken' }]));
      expect(retargetPreviewPath).not.toHaveBeenCalled();
    });
  });

  describe('new file and new folder inside a folder', () => {
    it('opens a collapsed folder, creates an empty file there and previews it', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, DOCS, copy.newFile);
      const field = await screen.findByPlaceholderText(copy.newFilePlaceholder);
      expect(toggleExpand).toHaveBeenCalledTimes(1);
      expect(toggleExpand).toHaveBeenCalledWith(DOCS.path);
      await user.type(field, ' draft.md {Enter}');

      await waitFor(() => expect(writeTextFile).toHaveBeenCalledTimes(1));
      expect(exists).toHaveBeenCalledWith('/work/site/docs/draft.md');
      expect(writeTextFile).toHaveBeenCalledWith('/work/site/docs/draft.md', '');
      expect(mkdir).not.toHaveBeenCalled();
      await waitFor(() => expect(openPreview).toHaveBeenCalledWith('/work/site/docs/draft.md'));
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it('creates a folder in a folder that is already open without closing it', async () => {
      const user = userEvent.setup();
      setTree({ expandedPaths: new Set([DOCS.path]), childrenByPath: new Map([[DOCS.path, [GUIDE]]]) });
      renderTree();

      await chooseFromRowMenu(user, DOCS, copy.newFolder);
      const field = await screen.findByPlaceholderText(copy.newFolderPlaceholder);
      expect(toggleExpand).not.toHaveBeenCalled();
      await user.type(field, 'assets{Enter}');

      await waitFor(() => expect(mkdir).toHaveBeenCalledTimes(1));
      expect(mkdir).toHaveBeenCalledWith('/work/site/docs/assets', { recursive: true });
      expect(writeTextFile).not.toHaveBeenCalled();
      expect(openPreview).not.toHaveBeenCalled();
      expect(row(GUIDE)).toBeInTheDocument();
    });

    it('never overwrites an existing entry', async () => {
      const user = userEvent.setup();
      vi.mocked(exists).mockResolvedValue(true);
      renderTree();

      await chooseFromRowMenu(user, DOCS, copy.newFile);
      await user.type(await screen.findByPlaceholderText(copy.newFilePlaceholder), 'guide.md{Enter}');

      await waitFor(() => expect(toasts()).toEqual([{ type: 'error', title: copy.newFileFailed, message: copy.alreadyExists }]));
      expect(writeTextFile).not.toHaveBeenCalled();
      expect(openPreview).not.toHaveBeenCalled();
    });

    it.each([
      ['an empty name', '', 'file'],
      ['a name with a slash', '../up.md', 'file'],
      ['a folder name with a slash', 'a/b', 'folder'],
    ] as const)('rejects %s', async (_label, name, kind) => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, DOCS, kind === 'file' ? copy.newFile : copy.newFolder);
      const field = await screen.findByPlaceholderText(kind === 'file' ? copy.newFilePlaceholder : copy.newFolderPlaceholder);
      if (name) await user.type(field, name);
      await user.keyboard('{Enter}');

      await waitFor(() => expect(toasts()).toEqual([{
        type: 'error',
        title: kind === 'file' ? copy.newFileFailed : copy.newFolderFailed,
        message: copy.invalidName,
      }]));
      expect(exists).not.toHaveBeenCalled();
      expect(writeTextFile).not.toHaveBeenCalled();
      expect(mkdir).not.toHaveBeenCalled();
    });

    it('creates nothing on Escape', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, DOCS, copy.newFile);
      await user.type(await screen.findByPlaceholderText(copy.newFilePlaceholder), 'draft.md{Escape}');

      await waitFor(() => expect(screen.queryByPlaceholderText(copy.newFilePlaceholder)).not.toBeInTheDocument());
      expect(writeTextFile).not.toHaveBeenCalled();
      expect(toasts()).toEqual([]);
    });
  });

  describe('the workspace folder menu', () => {
    it('creates a folder in the workspace folder', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromFolderMenu(user, copy.newFolder);
      await user.type(await screen.findByPlaceholderText(copy.newFolderPlaceholder), ' archive {Enter}');

      await waitFor(() => expect(mkdir).toHaveBeenCalledTimes(1));
      expect(exists).toHaveBeenCalledWith('/work/site/archive');
      expect(mkdir).toHaveBeenCalledWith('/work/site/archive', { recursive: true });
      expect(refresh).toHaveBeenCalledTimes(1);
    });

    it('says so when the folder already exists', async () => {
      const user = userEvent.setup();
      vi.mocked(exists).mockResolvedValue(true);
      renderTree();

      await chooseFromFolderMenu(user, copy.newFolder);
      await user.type(await screen.findByPlaceholderText(copy.newFolderPlaceholder), 'docs{Enter}');

      await waitFor(() => expect(toasts()).toEqual([{ type: 'error', title: copy.newFolderFailed, message: copy.alreadyExists }]));
      expect(mkdir).not.toHaveBeenCalled();
    });

    it('creates nothing for an empty name or on Escape', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromFolderMenu(user, copy.newFolder);
      await user.type(await screen.findByPlaceholderText(copy.newFolderPlaceholder), '{Enter}');
      await waitFor(() => expect(screen.queryByPlaceholderText(copy.newFolderPlaceholder)).not.toBeInTheDocument());

      await chooseFromFolderMenu(user, copy.newFolder);
      await user.type(await screen.findByPlaceholderText(copy.newFolderPlaceholder), 'archive{Escape}');
      await waitFor(() => expect(screen.queryByPlaceholderText(copy.newFolderPlaceholder)).not.toBeInTheDocument());

      expect(exists).not.toHaveBeenCalled();
      expect(mkdir).not.toHaveBeenCalled();
      expect(toasts()).toEqual([]);
    });

    it('copies picked files into the workspace folder without overwriting', async () => {
      const user = userEvent.setup();
      vi.mocked(openFileDialog).mockResolvedValue(['/downloads/report.pdf', '/downloads/notes.md'] as never);
      // notes.md and "notes (1).md" are taken.
      vi.mocked(exists).mockImplementation(async (path) => path === '/work/site/notes.md' || path === '/work/site/notes (1).md');
      renderTree();

      await chooseFromFolderMenu(user, copy.addFile);

      await waitFor(() => expect(copyFile).toHaveBeenCalledTimes(2));
      expect(openFileDialog).toHaveBeenCalledWith({ multiple: true });
      expect(copyFile).toHaveBeenNthCalledWith(1, '/downloads/report.pdf', '/work/site/report.pdf');
      expect(copyFile).toHaveBeenNthCalledWith(2, '/downloads/notes.md', '/work/site/notes (2).md');
      await waitFor(() => expect(refresh).toHaveBeenCalledTimes(1));
    });

    it('copies nothing when the picker is cancelled', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromFolderMenu(user, copy.addFile);

      await waitFor(() => expect(openFileDialog).toHaveBeenCalledTimes(1));
      expect(copyFile).not.toHaveBeenCalled();
      expect(refresh).not.toHaveBeenCalled();
    });

    it('opens the file picker after the workspace menu has closed', async () => {
      const user = userEvent.setup();
      let menuOpenWhenPickerOpened: boolean | null = null;
      vi.mocked(openFileDialog).mockImplementation(async () => {
        menuOpenWhenPickerOpened = document.querySelector('[role="menu"]') !== null;
        return null;
      });
      renderTree();

      await chooseFromFolderMenu(user, copy.addFile);

      await waitFor(() => expect(openFileDialog).toHaveBeenCalledTimes(1));
      expect(menuOpenWhenPickerOpened).toBe(false);
    });

    it('re-reads the folder and reveals it in the file manager', async () => {
      const user = userEvent.setup();
      const refresh = vi.fn();
      setTree({ refresh });
      renderTree();

      await chooseFromFolderMenu(user, copy.refresh);
      expect(refresh).toHaveBeenCalledTimes(1);

      await chooseFromFolderMenu(user, enUS.panel.openInFinder);
      await waitFor(() => expect(revealItemInDir).toHaveBeenCalledWith(ROOT));
    });
  });

  // The workspace folder is the first row of the tree; its entries sit one level in.
  describe('the workspace folder row', () => {
    const folderRow = () => screen.getByRole('button', { name: 'site' });

    it('comes first, open, with its entries one level in, and folds them away', async () => {
      const user = userEvent.setup();
      const { container } = renderTree();

      expect(folderRow()).toHaveAttribute('aria-expanded', 'true');
      expect(folderRow()).not.toHaveAttribute('title');
      const text = container.textContent ?? '';
      expect(text.indexOf('site')).toBeLessThan(text.indexOf('docs'));
      expect(folderRow().style.paddingLeft).toBe('6px');
      expect(row(DOCS).style.paddingLeft).toBe('20px');

      await user.click(folderRow());

      expect(folderRow()).toHaveAttribute('aria-expanded', 'false');
      expect(screen.queryByTitle(DOCS.path)).not.toBeInTheDocument();
      expect(screen.queryByTitle(NOTES.path)).not.toBeInTheDocument();

      await user.click(folderRow());
      expect(row(DOCS)).toBeInTheDocument();
    });

    it('is not there without a workspace, where the folder choice is the only button', () => {
      setTree({ rootPath: null, rootEntries: [] });
      renderTree();

      expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([enUS.panel.selectWorkspace]);
    });

    it('keeps its row above a folder that is gone, empty or cannot be read', () => {
      setTree({ rootMissing: true, rootEntries: [] });
      renderTree();

      expect(folderRow()).toBeInTheDocument();
      expect(screen.getByText(copy.folderDeleted)).toBeInTheDocument();
    });

    it('has a menu of the folder: re-read, file manager, new folder, add files and another workspace', async () => {
      const user = userEvent.setup();
      renderTree();

      const more = screen.getByRole('button', { name: copy.moreActions });
      expect(more).not.toHaveAttribute('title');
      await user.click(more);

      expect(menuItemNames()).toEqual([copy.refresh, enUS.panel.openInFinder, copy.newFolder, copy.addFile, copy.changeFolder]);
    });

    it('offers the same menu on a right-click of the folder row', async () => {
      renderTree();

      fireEvent.contextMenu(folderRow());

      expect(menuItemNames()).toEqual([copy.refresh, enUS.panel.openInFinder, copy.newFolder, copy.addFile, copy.changeFolder]);
    });

    describe('changing the workspace', () => {
      async function openChangeList(user: UserEvent) {
        await user.click(screen.getByRole('button', { name: copy.moreActions }));
        screen.getByRole('menuitem', { name: copy.changeFolder }).focus();
        await user.keyboard('{ArrowRight}');
        const menus = await screen.findAllByRole('menu');
        return menus[menus.length - 1];
      }

      it('lists the full path, then the recent folders as radio items with the folder in view checked, then the picker', async () => {
        const user = userEvent.setup();
        renderTree();

        const list = await openChangeList(user);

        expect(within(list).getAllByText(/./)[0]).toHaveTextContent(ROOT);
        const items = within(list).getAllByRole('menuitemradio');
        expect(items.map((item) => item.textContent)).toEqual(['site', 'other']);
        expect(within(list).getByRole('menuitemradio', { name: 'site' })).toHaveAttribute('aria-checked', 'true');
        expect(within(list).getByRole('menuitem', { name: enUS.panel.selectOtherFolder })).toBeInTheDocument();
      });

      it('offers the picker alone when no folder was used before', async () => {
        const user = userEvent.setup();
        useWorkspaceStore.setState({ recentPaths: [] });
        renderTree();

        const list = await openChangeList(user);

        expect(within(list).queryAllByRole('menuitemradio')).toEqual([]);
        expect(within(list).getByRole('menuitem', { name: enUS.panel.selectOtherFolder })).toBeInTheDocument();
      });

      it('switches to a folder that has access once the menu has closed', async () => {
        const user = userEvent.setup();
        renderTree();

        const list = await openChangeList(user);
        await user.click(within(list).getByRole('menuitemradio', { name: 'other' }));

        await waitFor(() => expect(onSwitchFolder).toHaveBeenCalledWith(OTHER));
        expect(screen.queryByRole('menu')).not.toBeInTheDocument();
        expect(folderNeedsAccess).toHaveBeenCalledWith(OTHER);
      });

      it('opens the system folder picker only after the menu has closed', async () => {
        const user = userEvent.setup();
        let menuOpenWhenPickerOpened: boolean | null = null;
        onSelectWorkspace.mockImplementation(() => {
          menuOpenWhenPickerOpened = document.querySelector('[role="menu"]') !== null;
        });
        renderTree();

        const list = await openChangeList(user);
        await user.click(within(list).getByRole('menuitem', { name: enUS.panel.selectOtherFolder }));

        await waitFor(() => expect(onSelectWorkspace).toHaveBeenCalledTimes(1));
        expect(menuOpenWhenPickerOpened).toBe(false);
        expect(onSwitchFolder).not.toHaveBeenCalled();
      });

      it('leaves the folder alone when the menu is dismissed with Escape', async () => {
        const user = userEvent.setup();
        renderTree();

        await openChangeList(user);
        await user.keyboard('{Escape}{Escape}');

        await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
        expect(onSwitchFolder).not.toHaveBeenCalled();
        expect(onSelectWorkspace).not.toHaveBeenCalled();
      });
    });
  });

  describe('the other row actions', () => {
    it('reveals the row in the file manager', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.revealInFinder);

      await waitFor(() => expect(revealItemInDir).toHaveBeenCalledWith(NOTES.path));
    });

    it('copies the full path', async () => {
      const user = userEvent.setup();
      const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
      writeText.mockClear();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.copyPath);

      await waitFor(() => expect(toasts()).toEqual([{ type: 'success', title: copy.copyPathDone, message: undefined }]));
      expect(writeText).toHaveBeenCalledWith(NOTES.path);
    });

    it('hands a file to the chat as a workspace attachment', async () => {
      const user = userEvent.setup();
      useChatStore.setState({ activeConversationId: 'conv-1' });
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.addToChat);

      await waitFor(() => expect(addPendingAttachment).toHaveBeenCalledTimes(1));
      expect(addPendingAttachment).toHaveBeenCalledWith(expect.objectContaining({ path: NOTES.path, readScope: 'workspace' }));
      expect(toasts()).toEqual([{ type: 'success', title: copy.addedToChat, message: undefined }]);
    });
  });

  describe('opening', () => {
    it('previews a file and toggles a folder on click', async () => {
      const user = userEvent.setup();
      renderTree();

      await user.click(row(NOTES));
      expect(openPreview).toHaveBeenCalledWith(NOTES.path);
      expect(toggleExpand).not.toHaveBeenCalled();

      await user.click(row(DOCS));
      expect(toggleExpand).toHaveBeenCalledWith(DOCS.path);
      expect(openPreview).toHaveBeenCalledTimes(1);
    });

    it('does the same from the keyboard with Enter and Space', async () => {
      const user = userEvent.setup();
      renderTree();

      act(() => row(NOTES).focus());
      await user.keyboard('{Enter}');
      expect(openPreview).toHaveBeenCalledTimes(1);

      act(() => row(DOCS).focus());
      await user.keyboard(' ');
      expect(toggleExpand).toHaveBeenCalledTimes(1);
      expect(toggleExpand).toHaveBeenCalledWith(DOCS.path);
    });

    it('reaches the rows in order with Tab', async () => {
      const user = userEvent.setup();
      setTree({ expandedPaths: new Set([DOCS.path]), childrenByPath: new Map([[DOCS.path, [GUIDE]]]) });
      renderTree();

      act(() => screen.getByRole('button', { name: copy.moreActions }).focus());
      const order: Array<string | null> = [];
      for (let i = 0; i < 4; i += 1) {
        await user.tab();
        order.push(document.activeElement?.getAttribute('title') ?? null);
      }

      expect(order).toEqual([DOCS.path, GUIDE.path, NOTES.path, PLAN.path]);
    });

    it('keeps the indentation of each level, under the workspace folder row', () => {
      setTree({ expandedPaths: new Set([DOCS.path]), childrenByPath: new Map([[DOCS.path, [GUIDE]]]) });
      renderTree();

      expect(screen.getByRole('button', { name: 'site' }).style.paddingLeft).toBe('6px');
      expect(row(DOCS).style.paddingLeft).toBe('20px');
      expect(row(GUIDE).style.paddingLeft).toBe('34px');
      expect(row(GUIDE).style.paddingRight).toBe('6px');
    });

    it('shows what is inside an open folder, in order, and the states of a folder', () => {
      const empty: WorkspaceTreeEntry = { name: 'empty', path: '/work/site/empty', isDirectory: true, isSymlink: false };
      const loading: WorkspaceTreeEntry = { name: 'loading', path: '/work/site/loading', isDirectory: true, isSymlink: false };
      const broken: WorkspaceTreeEntry = { name: 'broken', path: '/work/site/broken', isDirectory: true, isSymlink: false };
      setTree({
        rootEntries: [DOCS, empty, loading, broken, NOTES],
        expandedPaths: new Set([DOCS.path, empty.path, loading.path, broken.path]),
        childrenByPath: new Map([[DOCS.path, [GUIDE]], [empty.path, []]]),
        loadingPaths: new Set([loading.path]),
        errorsByPath: new Map([[broken.path, 'denied']]),
      });
      const { container } = renderTree();

      const text = container.textContent ?? '';
      const order = ['docs', 'guide.md', 'empty', copy.empty, 'loading', copy.loading, 'broken', copy.loadError, 'notes.md'];
      const positions = order.map((word) => text.indexOf(word));
      expect(positions.every((position) => position >= 0)).toBe(true);
      expect([...positions].sort((a, b) => a - b)).toEqual(positions);
    });

    const emptyStates: Array<[string, Partial<UseWorkspaceTreeResult>, string]> = [
      ['a deleted folder', { rootMissing: true, rootEntries: [] }, copy.folderDeleted],
      ['a folder that cannot be read', { rootError: 'denied', rootEntries: [] }, copy.loadError],
      ['a folder still loading', { isRootLoading: true, rootEntries: [] }, copy.loading],
      ['an empty folder', { rootEntries: [] }, copy.empty],
    ];
    it.each(emptyStates)('says so for %s', (_label, overrides, message) => {
      setTree(overrides);
      renderTree();

      expect(screen.getByText(message)).toBeInTheDocument();
    });

    it('offers the folder choice while there is no workspace', () => {
      onSelectWorkspace.mockClear();
      setTree({ rootPath: null, rootEntries: [] });
      renderTree();

      fireEvent.click(screen.getByRole('button', { name: enUS.panel.selectWorkspace }));

      expect(onSelectWorkspace).toHaveBeenCalledTimes(1);
    });

    it('offers a re-read for a folder that cannot be read', () => {
      const refresh = vi.fn();
      setTree({ rootError: 'denied', rootEntries: [], refresh });
      renderTree();

      fireEvent.click(screen.getByRole('button', { name: copy.refresh }));

      expect(refresh).toHaveBeenCalledTimes(1);
    });
  });
});

// The tree on the design system: one right-click menu per row, a confirmation dialog
// for delete, and rows that stay put while the rest of the tree changes.
describe('WorkspaceFileTree menus and rows', () => {

  describe('the right-click menu', () => {
    it('offers the file actions for a file', () => {
      renderTree();

      fireEvent.contextMenu(row(NOTES));

      expect(menuItemNames()).toEqual([copy.revealInFinder, copy.addToChat, copy.copyPath, copy.rename, copy.delete]);
      expect(screen.queryByRole('menuitem', { name: copy.newFile })).not.toBeInTheDocument();
    });

    it('offers the folder actions for a folder', () => {
      renderTree();

      fireEvent.contextMenu(row(DOCS));

      expect(menuItemNames()).toEqual([copy.revealInFinder, copy.copyPath, copy.rename, copy.newFile, copy.newFolder, copy.delete]);
      expect(screen.queryByRole('menuitem', { name: copy.addToChat })).not.toBeInTheDocument();
    });

    it('closes before the rename field appears, and the field has the focus', async () => {
      const user = userEvent.setup();
      renderTree();

      fireEvent.contextMenu(row(NOTES));
      await user.click(screen.getByRole('menuitem', { name: copy.rename }));

      const field = await screen.findByRole('textbox');
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(document.activeElement).toBe(field);
      expect(field).toHaveValue('notes.md');
    });

    it('gives the focus back to the row when a rename is cancelled with Escape', async () => {
      const user = userEvent.setup();
      renderTree();

      fireEvent.contextMenu(row(NOTES));
      await user.click(screen.getByRole('menuitem', { name: copy.rename }));
      await screen.findByRole('textbox');
      await user.keyboard('{Escape}');

      await waitFor(() => expect(row(NOTES)).toHaveFocus());
    });

    it('closes before the delete confirmation opens, and the confirmation is a dialog', async () => {
      const user = userEvent.setup();
      const order: string[] = [];
      const observer = new MutationObserver(() => {
        if (document.querySelector('[role="alertdialog"]')) {
          order.push(document.querySelector('[role="menu"]') ? 'dialog-with-menu' : 'dialog-without-menu');
        }
      });
      renderTree();
      observer.observe(document.body, { childList: true, subtree: true });

      fireEvent.contextMenu(row(NOTES));
      await user.click(screen.getByRole('menuitem', { name: copy.delete }));

      const dialog = await screen.findByRole('alertdialog', { name: enUS.panel.fileTree.confirmDelete });
      observer.disconnect();
      expect(order).not.toContain('dialog-with-menu');
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(invoke).not.toHaveBeenCalled();
      // A stray Enter lands on Cancel, and the destructive button looks destructive.
      expect(within(dialog).getByRole('button', { name: 'Cancel' })).toHaveFocus();
      expect(within(dialog).getByRole('button', { name: copy.moveToTrash })).toHaveClass('text-danger');

      passSettleInterval();
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
      expect(invoke).not.toHaveBeenCalled();
      await waitFor(() => expect(row(NOTES)).toHaveFocus());

      fireEvent.contextMenu(row(NOTES));
      await user.click(screen.getByRole('menuitem', { name: copy.delete }));
      const asked = await screen.findByRole('alertdialog');
      passSettleInterval();
      await user.click(within(asked).getByRole('button', { name: copy.moveToTrash }));

      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
      expect(invoke).toHaveBeenCalledWith('move_to_trash', { path: NOTES.path });
    });

    it('moves only the highlight with the arrow keys', async () => {
      const user = userEvent.setup();
      const writeText = vi.spyOn(navigator.clipboard, 'writeText').mockResolvedValue(undefined);
      writeText.mockClear();
      renderTree();

      fireEvent.contextMenu(row(NOTES));
      await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}');

      expect(screen.getByRole('menuitem', { name: copy.delete })).toHaveAttribute('data-highlighted');
      expect(screen.getByRole('menu')).toBeInTheDocument();
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect(revealItemInDir).not.toHaveBeenCalled();
      expect(addPendingAttachment).not.toHaveBeenCalled();
      expect(writeText).not.toHaveBeenCalled();
      expect(invoke).not.toHaveBeenCalled();
      expect(rename).not.toHaveBeenCalled();

      await user.keyboard('{ArrowUp}');
      expect(screen.getByRole('menuitem', { name: copy.rename })).toHaveAttribute('data-highlighted');

      await user.keyboard('{Enter}');

      expect(document.activeElement).toBe(await screen.findByRole('textbox'));
      expect(invoke).not.toHaveBeenCalled();
    });

    it('leaves everything alone when the menu is dismissed with Escape', async () => {
      const user = userEvent.setup();
      renderTree();

      fireEvent.contextMenu(row(NOTES));
      await user.keyboard('{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}{ArrowDown}{Escape}');

      await closeHookRan(ROW_MENU);
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
      expect(invoke).not.toHaveBeenCalled();
    });

    // A menu reopened during its exit animation stays mounted: the close hook never ran
    // for the choice made before, and opening again must forget it.
    it('forgets a Delete whose close hook never ran when the same menu opens again', async () => {
      const user = userEvent.setup();
      renderTree();

      fireEvent.contextMenu(row(NOTES));
      act(() => rowMenus.itemSelect.get(copy.delete)?.(new Event('select')));
      act(() => rowMenus.rowMenuOpenChange.current?.(true));
      await user.keyboard('{Escape}');

      await closeHookRan(ROW_MENU);
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(screen.queryByText(copy.confirmDelete)).not.toBeInTheDocument();
      expect(invoke).not.toHaveBeenCalled();
    });

    it('forgets a Delete whose close hook never ran when another row opens its menu', async () => {
      const user = userEvent.setup();
      renderTree();

      fireEvent.contextMenu(row(NOTES));
      act(() => rowMenus.itemSelect.get(copy.delete)?.(new Event('select')));
      fireEvent.contextMenu(row(PLAN));

      await closeHookRan(ROW_MENU);
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();

      await user.keyboard('{Escape}');

      await closeHookRan(ROW_MENU);
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(invoke).not.toHaveBeenCalled();
    });

    it('forgets a Delete when the workspace folder menu opens before the row menu has gone', async () => {
      // The open row menu blocks the pointer outside it; the press still reaches the button.
      const user = userEvent.setup({ pointerEventsCheck: 0 });
      renderTree();

      fireEvent.contextMenu(row(NOTES));
      act(() => rowMenus.itemSelect.get(copy.delete)?.(new Event('select')));
      // An open menu hides the rest of the page from assistive technology.
      await user.click(screen.getByRole('button', { name: copy.moreActions, hidden: true }));

      await closeHookRan(ROW_MENU);
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(screen.getByRole('menu')).toBeInTheDocument();

      await user.keyboard('{Escape}');

      await closeHookRan(FOLDER_MENU);
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(invoke).not.toHaveBeenCalled();
    });

    it('acts on the row that was right-clicked last when a second row is right-clicked with the menu open', async () => {
      const user = userEvent.setup();
      renderTree();

      fireEvent.contextMenu(row(NOTES));
      fireEvent.contextMenu(row(DOCS));

      expect(screen.getAllByRole('menu')).toHaveLength(1);
      expect(menuItemNames()).toEqual([copy.revealInFinder, copy.copyPath, copy.rename, copy.newFile, copy.newFolder, copy.delete]);

      await user.click(screen.getByRole('menuitem', { name: copy.delete }));

      const dialog = await screen.findByRole('alertdialog', { name: copy.confirmDelete });
      expect(screen.getAllByRole('alertdialog')).toHaveLength(1);
      expect(dialog).toHaveTextContent('docs');
      passSettleInterval();
      await user.click(within(dialog).getByRole('button', { name: copy.moveToTrash }));
      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
      expect(invoke).toHaveBeenCalledWith('move_to_trash', { path: DOCS.path });
    });

    it('does not open for a right-click that is not on a row', async () => {
      const user = userEvent.setup();
      const empty: WorkspaceTreeEntry = { name: 'empty', path: '/work/site/empty', isDirectory: true, isSymlink: false };
      setTree({
        rootEntries: [DOCS, empty, NOTES],
        expandedPaths: new Set([empty.path]),
        childrenByPath: new Map([[empty.path, []]]),
      });
      renderTree();

      // A row was right-clicked before, so the menu has a row to show if it opened.
      fireEvent.contextMenu(row(NOTES));
      await user.keyboard('{Escape}');
      await closeHookRan(ROW_MENU);

      const onHint = fireEvent.contextMenu(screen.getByText(copy.empty));
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      // The page's own menu is cancelled there, like on the rest of the list.
      expect(onHint).toBe(false);

      await chooseFromRowMenu(user, DOCS, copy.newFile);
      const createField = await screen.findByPlaceholderText(copy.newFilePlaceholder);
      const onCreateField = fireEvent.contextMenu(createField);
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      // A right-click in a name field is left to the field.
      expect(onCreateField).toBe(true);
      fireEvent.contextMenu(createField.parentElement as HTMLElement);
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      await user.keyboard('{Escape}');

      await chooseFromRowMenu(user, NOTES, copy.rename);
      const renameField = await screen.findByRole('textbox');
      expect(fireEvent.contextMenu(renameField)).toBe(true);
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('opens for a context-menu event raised on the focused row', async () => {
      const user = userEvent.setup();
      renderTree();

      act(() => row(NOTES).focus());
      act(() => { row(NOTES).dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true })); });

      expect(menuItemNames()).toEqual([copy.revealInFinder, copy.addToChat, copy.copyPath, copy.rename, copy.delete]);

      await user.keyboard('{Escape}');
      await closeHookRan(ROW_MENU);
      expect(row(NOTES)).toHaveFocus();
    });

    // The watcher can take a file away while its menu is still open.
    it('does nothing for a Delete chosen for a row that has left the tree', async () => {
      const user = userEvent.setup();
      renderTree();

      fireEvent.contextMenu(row(NOTES));
      patchTree({ rootEntries: [DOCS, PLAN] });
      await user.click(screen.getByRole('menuitem', { name: copy.delete }));

      await closeHookRan(ROW_MENU);
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
      expect(screen.queryByText(copy.confirmDelete)).not.toBeInTheDocument();
      expect(invoke).not.toHaveBeenCalled();
    });

    it('drops a pending Rename when the row leaves the tree, also when the file comes back', async () => {
      const user = userEvent.setup();
      renderTree();

      fireEvent.contextMenu(row(NOTES));
      act(() => rowMenus.itemSelect.get(copy.rename)?.(new Event('select')));
      patchTree({ rootEntries: [DOCS, PLAN] });
      // The file comes back under the same path: it must not start in rename mode.
      patchTree({ rootEntries: [DOCS, NOTES, PLAN] });
      await user.keyboard('{Escape}');

      await closeHookRan(ROW_MENU);
      expect(rowMenus.fieldsRendered).toEqual([]);
      expect(row(NOTES)).toBeInTheDocument();
    });
  });

  // A touch or a pen that stays down opens the right-click menu after LONG_PRESS_MS, with no
  // right-click event.
  describe('a long press', () => {
    const LONG_PRESS_MS = 700;
    const FILE_ITEMS = [copy.revealInFinder, copy.addToChat, copy.copyPath, copy.rename, copy.delete];
    const FOLDER_ITEMS = [copy.revealInFinder, copy.copyPath, copy.rename, copy.newFile, copy.newFolder, copy.delete];

    beforeEach(() => { vi.useFakeTimers({ shouldAdvanceTime: true }); });
    afterEach(() => { vi.useRealTimers(); });

    async function rightClickThenClose(entry: WorkspaceTreeEntry) {
      fireEvent.contextMenu(row(entry));
      fireEvent.keyDown(screen.getByRole('menu'), { key: 'Escape' });
      await act(() => vi.runOnlyPendingTimersAsync());
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    }

    function hold(target: HTMLElement, pointerType: string) {
      fireEvent.pointerDown(target, { button: 0, pointerType });
      act(() => { vi.advanceTimersByTime(LONG_PRESS_MS); });
    }

    it.each(['touch', 'pen'])('opens the menu of the pressed row after another row was right-clicked, and Delete there asks about that row (%s)', async (pointerType) => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderTree();
      await rightClickThenClose(NOTES);

      hold(row(PLAN), pointerType);

      expect(screen.getAllByRole('menu')).toHaveLength(1);
      expect(menuItemNames()).toEqual(FILE_ITEMS);
      expect(row(PLAN)).toHaveClass('bg-fill-hover');
      expect(row(NOTES)).not.toHaveClass('bg-fill-hover');

      await user.click(screen.getByRole('menuitem', { name: copy.delete }));

      const dialog = await screen.findByRole('alertdialog', { name: copy.confirmDelete });
      expect(dialog).toHaveTextContent('plan.md');
      expect(dialog).not.toHaveTextContent('notes.md');
      passSettleInterval();
      await user.click(within(dialog).getByRole('button', { name: copy.moveToTrash }));

      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
      expect(invoke).toHaveBeenCalledWith('move_to_trash', { path: PLAN.path });
    });

    it('offers the folder actions for a pressed folder after a file was right-clicked', async () => {
      renderTree();
      await rightClickThenClose(NOTES);

      hold(row(DOCS), 'touch');

      expect(menuItemNames()).toEqual(FOLDER_ITEMS);
    });

    it('renames the pressed row after another row was right-clicked', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      renderTree();
      await rightClickThenClose(NOTES);

      hold(row(PLAN), 'touch');
      await user.click(screen.getByRole('menuitem', { name: copy.rename }));

      expect(await screen.findByRole('textbox')).toHaveValue('plan.md');
      expect(row(NOTES)).toBeInTheDocument();
    });

    it('opens the menu of the pressed row when no row was right-clicked before', () => {
      renderTree();

      hold(row(PLAN), 'touch');

      expect(menuItemNames()).toEqual(FILE_ITEMS);
      expect(row(PLAN)).toHaveClass('bg-fill-hover');
    });

    it('opens nothing for a press that is not on a row', async () => {
      const user = userEvent.setup({ advanceTimers: vi.advanceTimersByTime });
      const empty: WorkspaceTreeEntry = { name: 'empty', path: '/work/site/empty', isDirectory: true, isSymlink: false };
      setTree({
        rootEntries: [DOCS, empty, NOTES],
        expandedPaths: new Set([empty.path]),
        childrenByPath: new Map([[empty.path, []]]),
      });
      renderTree();
      // A row was right-clicked before, so the menu has a row to show if it opened.
      await rightClickThenClose(NOTES);

      hold(row(NOTES).parentElement as HTMLElement, 'touch');
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();

      hold(screen.getByText(copy.empty), 'touch');
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();

      await chooseFromRowMenu(user, NOTES, copy.rename);
      hold(await screen.findByRole('textbox'), 'touch');
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('opens nothing between the rows after a row was pressed and released', () => {
      renderTree();
      fireEvent.pointerDown(row(NOTES), { button: 0, pointerType: 'touch' });
      fireEvent.pointerUp(row(NOTES), { button: 0, pointerType: 'touch' });

      hold(row(NOTES).parentElement as HTMLElement, 'touch');

      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('opens the right-clicked row after a refused long press', () => {
      renderTree();
      hold(row(NOTES).parentElement as HTMLElement, 'touch');
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();

      fireEvent.contextMenu(row(DOCS));

      expect(menuItemNames()).toEqual(FOLDER_ITEMS);
      expect(row(DOCS)).toHaveClass('bg-fill-hover');
    });

    it('opens nothing when the press ends before the time is up', () => {
      renderTree();
      fireEvent.pointerDown(row(PLAN), { button: 0, pointerType: 'touch' });
      act(() => { vi.advanceTimersByTime(LONG_PRESS_MS - 1); });
      fireEvent.pointerUp(row(PLAN), { button: 0, pointerType: 'touch' });

      act(() => { vi.advanceTimersByTime(LONG_PRESS_MS); });

      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('opens nothing for a mouse button that stays down', async () => {
      renderTree();
      await rightClickThenClose(NOTES);

      hold(row(PLAN), 'mouse');

      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    });

    it('keeps the menu of the right-clicked row while another row is pressed', () => {
      renderTree();
      fireEvent.contextMenu(row(DOCS));

      fireEvent.pointerDown(row(NOTES), { button: 0, pointerType: 'touch' });

      expect(menuItemNames()).toEqual(FOLDER_ITEMS);
      expect(row(DOCS)).toHaveClass('bg-fill-hover');
      expect(row(NOTES)).not.toHaveClass('bg-fill-hover');
    });

    it('opens the row of the mouse right-click made while a touch is held on another row', () => {
      renderTree();
      fireEvent.pointerDown(row(NOTES), { button: 0, pointerType: 'touch' });

      fireEvent.pointerDown(row(DOCS), { button: 2, pointerType: 'mouse' });
      fireEvent.contextMenu(row(DOCS));
      act(() => { vi.advanceTimersByTime(LONG_PRESS_MS); });

      expect(screen.getAllByRole('menu')).toHaveLength(1);
      expect(menuItemNames()).toEqual(FOLDER_ITEMS);
    });
  });

  describe('the delete question', () => {
    it('names the file it is about and keeps its row marked while it is open', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.delete);

      const dialog = await screen.findByRole('alertdialog', { name: copy.confirmDelete });
      expect(dialog).toHaveTextContent('notes.md');
      expect(row(NOTES)).toHaveClass('bg-fill-hover');
      expect(row(PLAN)).not.toHaveClass('bg-fill-hover');

      passSettleInterval();
      await user.click(within(dialog).getByRole('button', { name: 'Cancel' }));

      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument());
      await waitFor(() => expect(row(NOTES)).not.toHaveClass('bg-fill-hover'));
    });

    it('stays about the row it was asked for when another row is right-clicked afterwards', async () => {
      const user = userEvent.setup();
      renderTree();

      await chooseFromRowMenu(user, NOTES, copy.delete);
      const dialog = await screen.findByRole('alertdialog', { name: copy.confirmDelete });
      fireEvent.contextMenu(row(PLAN));
      await user.keyboard('{Escape}');
      await closeHookRan(ROW_MENU);

      expect(dialog).toHaveTextContent('notes.md');
      expect(dialog).not.toHaveTextContent('plan.md');
      expect(row(NOTES)).toHaveClass('bg-fill-hover');

      passSettleInterval();
      await user.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: copy.moveToTrash }));

      await waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
      expect(invoke).toHaveBeenCalledWith('move_to_trash', { path: NOTES.path });
    });
  });

  describe('the workspace folder menu', () => {
    it('closes before the folder name field appears, and the field has the focus', async () => {
      const user = userEvent.setup();
      renderTree();

      await user.click(screen.getByRole('button', { name: copy.moreActions }));
      await user.click(screen.getByRole('menuitem', { name: copy.newFolder }));

      const field = await screen.findByPlaceholderText(copy.newFolderPlaceholder);
      expect(screen.queryByRole('menu')).not.toBeInTheDocument();
      expect(document.activeElement).toBe(field);
    });

    it('forgets New folder when the menu opens again before its close hook ran', async () => {
      const user = userEvent.setup();
      renderTree();

      await user.click(screen.getByRole('button', { name: copy.moreActions }));
      act(() => rowMenus.itemSelect.get(copy.newFolder)?.(new Event('select')));
      fireEvent.contextMenu(row(NOTES));
      await closeHookRan(FOLDER_MENU);
      await user.keyboard('{Escape}');
      await closeHookRan(ROW_MENU);

      // A field that showed up would lose the focus to the row menu and go away at once,
      // so the test looks at what was rendered.
      expect(rowMenus.fieldsRendered).toEqual([]);
    });
  });

  describe('rows', () => {
    it('are buttons named by the file, with the path as the native hint', () => {
      renderTree();

      const notes = screen.getByRole('button', { name: 'notes.md' });
      expect(notes).toHaveAttribute('title', NOTES.path);
      expect(notes.tagName).toBe('BUTTON');
    });

    // Each mounted menu listens for every key press on the document, so the files share
    // one right-click menu however many there are; the workspace folder's row has its own.
    it('share one right-click menu, and a right-click leaves the row in place', async () => {
      const user = userEvent.setup();
      renderTree();
      const notes = row(NOTES);
      const plan = row(PLAN);

      for (const entry of [NOTES, PLAN, DOCS]) {
        fireEvent.contextMenu(row(entry));
        await user.keyboard('{Escape}');
        await closeHookRan(ROW_MENU);
      }

      expect(rowMenus.instances.size).toBe(2);
      expect(row(NOTES)).toBe(notes);
      expect(row(PLAN)).toBe(plan);
    });

    // A state attribute on the list would make the browser restyle every row at each
    // opening and closing of the menu.
    it('sit in a list that carries no menu state', () => {
      renderTree();
      const list = row(NOTES).parentElement as HTMLElement;
      expect(list).not.toHaveAttribute('data-state');

      fireEvent.contextMenu(row(NOTES));

      expect(screen.getByRole('menu')).toBeInTheDocument();
      expect(list).not.toHaveAttribute('data-state');
    });

    it('carry the hover fill while the menu is about them', async () => {
      const user = userEvent.setup();
      renderTree();

      fireEvent.contextMenu(row(NOTES));
      expect(row(NOTES)).toHaveClass('bg-fill-hover');
      expect(row(PLAN)).not.toHaveClass('bg-fill-hover');

      fireEvent.contextMenu(row(PLAN));
      expect(row(PLAN)).toHaveClass('bg-fill-hover');
      expect(row(NOTES)).not.toHaveClass('bg-fill-hover');

      await user.keyboard('{Escape}');
      await waitFor(() => expect(row(PLAN)).not.toHaveClass('bg-fill-hover'));
    });

    it('marks the previewed file and nothing else', () => {
      usePreviewStore.setState({ previewFilePath: NOTES.path });
      renderTree();

      expect(row(NOTES)).toHaveClass('bg-fill-selected');
      expect(row(PLAN)).not.toHaveClass('bg-fill-selected');
      expect(row(PLAN)).toHaveClass('hover:bg-fill-hover');
      expect(row(DOCS)).not.toHaveClass('bg-fill-selected');
    });

    it('never marks a folder, even when its path is the previewed one', () => {
      usePreviewStore.setState({ previewFilePath: DOCS.path });
      renderTree();

      expect(row(DOCS)).not.toHaveClass('bg-fill-selected');
    });

    it('renders only the rows whose own state changed', () => {
      setTree({ expandedPaths: new Set([DOCS.path]), childrenByPath: new Map([[DOCS.path, [GUIDE]]]) });
      renderTree();
      expect([...rowMenus.renders].sort()).toEqual([DOCS.path, GUIDE.path, NOTES.path, PLAN.path].sort());

      // Another file is previewed: the row that gains the mark and the one that loses it.
      rowMenus.renders.length = 0;
      act(() => usePreviewStore.setState({ previewFilePath: NOTES.path }));
      expect(rowMenus.renders).toEqual([NOTES.path]);
      rowMenus.renders.length = 0;
      act(() => usePreviewStore.setState({ previewFilePath: PLAN.path }));
      expect([...rowMenus.renders].sort()).toEqual([NOTES.path, PLAN.path].sort());

      // The watcher re-reads every folder: same files, new objects.
      rowMenus.renders.length = 0;
      patchTree({
        rootEntries: [{ ...DOCS }, { ...NOTES }, { ...PLAN }],
        childrenByPath: new Map([[DOCS.path, [{ ...GUIDE }]]]),
        loadingPaths: new Set(),
        errorsByPath: new Map(),
      });
      expect(rowMenus.renders).toEqual([]);

      // A folder closes and opens: only that folder's row, and the rows that come back.
      act(() => toggleExpand(DOCS.path));
      expect(rowMenus.renders).toEqual([DOCS.path]);
      rowMenus.renders.length = 0;
      act(() => toggleExpand(DOCS.path));
      expect([...rowMenus.renders].sort()).toEqual([DOCS.path, GUIDE.path].sort());

      // A new file arrives: only its row.
      rowMenus.renders.length = 0;
      const added: WorkspaceTreeEntry = { name: 'added.md', path: '/work/site/added.md', isDirectory: false, isSymlink: false };
      patchTree({ rootEntries: [DOCS, added, NOTES, PLAN] });
      expect(rowMenus.renders).toEqual([added.path]);

      // The menu opens on a row: that row. It moves to another row: those two rows.
      rowMenus.renders.length = 0;
      fireEvent.contextMenu(row(GUIDE));
      expect(rowMenus.renders).toEqual([GUIDE.path]);
      rowMenus.renders.length = 0;
      fireEvent.contextMenu(row(DOCS));
      expect([...rowMenus.renders].sort()).toEqual([DOCS.path, GUIDE.path].sort());
    });

    it('renders neither the rows nor the workspace folder menu when the panel around the tree renders again', () => {
      const view = renderTree();
      rowMenus.renders.length = 0;
      const folderMenuRenders = rowMenus.folderMenuRenders.count;
      expect(folderMenuRenders).toBeGreaterThan(0);

      view.rerender(
        <DesignSystemProvider>
          <WorkspaceFileTree onSelectWorkspace={onSelectWorkspace} onSwitchFolder={onSwitchFolder} folderNeedsAccess={folderNeedsAccess} />
        </DesignSystemProvider>,
      );

      expect(rowMenus.renders).toEqual([]);
      expect(rowMenus.folderMenuRenders.count).toBe(folderMenuRenders);
    });
  });

  describe('name fields', () => {
    it('are design-system text fields', async () => {
      const user = userEvent.setup();
      renderTree();

      fireEvent.contextMenu(row(NOTES));
      await user.click(screen.getByRole('menuitem', { name: copy.rename }));

      const field = await screen.findByRole('textbox');
      expect(field).toHaveClass('bg-field');
      expect(field).toHaveClass('border-control-border');
      expect(field).toHaveClass('flex-1');
    });
  });
});
