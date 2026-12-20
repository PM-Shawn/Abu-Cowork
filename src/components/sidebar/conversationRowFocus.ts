import { useLayoutEffect, useMemo, useReducer, useRef } from 'react';
import { lastInputWasPointer } from '@/components/ds/input-modality';
import { focusIsOnWindow } from '@/components/toolbox/cardFocus';

/**
 * Keyboard focus for the conversation rows of the sidebar. A row leaves its list when its
 * conversation is deleted from the row's menu. The focus then stays in that list: it goes to the
 * row that took its place, else the list's last row, and once the list is empty to the list's
 * home (a project's own row), else the entry that starts a conversation, so it never ends up on
 * the window. The notice that offers to undo the delete is not given the focus.
 *
 * Capture the list and position at selection. During confirmation or IPC the conversation
 * can move between the waiting list, recent tasks and projects. Only a successful delete
 * schedules a focus change, even if the original row has already left the page.
 */

const ROW = 'data-conversation-row';
const GROUP = 'data-conversation-group';
const NEW_TASK = '[data-sidebar-action="new-task"]';

/** Spread on the element that is a conversation's row; `id` is how the row is found again. */
export function conversationRowProps(id: string, group: string): Record<string, string> {
  return { [ROW]: id, [GROUP]: group };
}

/** The conversation's row on the page, or null. */
export function conversationRowElement(id: string): HTMLElement | null {
  return allRows().find((row) => row.getAttribute(ROW) === id) ?? null;
}

/** Where a row sat when it was noted. */
interface ConversationRowPlace {
  id: string;
  group: string | null;
  menu: Element | null;
  /** Its place among the rows of that list, or -1. */
  index: number;
}

const allRows = () => Array.from(document.querySelectorAll<HTMLElement>(`[${ROW}]`));
const rowsIn = (group: string | null) => allRows().filter(row => row.getAttribute(GROUP) === group);

/** False when the page shows neither a row of the list, nor its home, nor the entry that starts a conversation. */
function focusAfter(place: ConversationRowPlace, home: HTMLElement | null): boolean {
  // A group can briefly have no rows, unmount, then return before deletion finishes.
  const left = rowsIn(place.group);
  const target = (place.index >= 0 ? left[Math.min(place.index, left.length - 1)] : undefined)
    ?? (home?.isConnected ? home : null)
    ?? document.querySelector<HTMLElement>(NEW_TASK);
  target?.focus(lastInputWasPointer() ? { focusVisible: false } : undefined);
  return target !== null && target !== undefined;
}

export interface ConversationRowFocus {
  /** Call the returned function only when the delete succeeds. */
  capture: (id: string) => () => void;
  /** A row menu opened: a row noted for a menu that never finished closing is dropped. */
  forget: () => void;
  /**
   * For the row menus' close hook. When the noted row has gone meanwhile, the focus goes on from
   * it and `event.preventDefault()` keeps the menu from handing it elsewhere.
   */
  afterMenuClose: (event: Event) => void;
}

/**
 * For a delete started outside the sidebar (占用空间 in 设置 → 云端): the focus is in a window
 * over the page and its owner places it, so the sidebar's rows move none.
 */
export const NO_CONVERSATION_ROW_FOCUS: ConversationRowFocus = {
  capture: () => () => undefined,
  forget: () => undefined,
  afterMenuClose: () => undefined,
};

/**
 * For the owner of one list of rows. The focus moves only when it would otherwise be on the
 * window. `home` gives the control the focus goes to once the list is empty (a project's own
 * row); without it, or once that control has left the page, the entry that starts a conversation.
 */
export function useConversationRowFocus(home?: () => HTMLElement | null): ConversationRowFocus {
  const leaving = useRef<ConversationRowPlace | null>(null);
  const [, scheduleFocus] = useReducer((revision: number) => revision + 1, 0);
  const homeOf = useRef(home);
  useLayoutEffect(() => { homeOf.current = home; });
  useLayoutEffect(() => {
    const place = leaving.current;
    if (!place || conversationRowElement(place.id)) return;
    // The menu the delete was chosen from is still closing with the focus in it: its close
    // hook moves on from here.
    if (place.menu?.contains(document.activeElement)) return;
    leaving.current = null;
    if (focusIsOnWindow()) focusAfter(place, homeOf.current?.() ?? null);
  });
  return useMemo(() => ({
    capture: (id) => {
      const row = conversationRowElement(id);
      const group = row?.getAttribute(GROUP) ?? null;
      const menu = document.activeElement?.closest('[role="menu"]') ?? null;
      const index = row ? rowsIn(group).indexOf(row) : -1;
      return () => {
        leaving.current = { id, group, menu, index };
        scheduleFocus();
      };
    },
    forget: () => { leaving.current = null; },
    afterMenuClose: (event) => {
      const place = leaving.current;
      if (!place || conversationRowElement(place.id)) return;
      leaving.current = null;
      if (!focusIsOnWindow() && !place.menu?.contains(document.activeElement)) return;
      if (focusAfter(place, homeOf.current?.() ?? null)) event.preventDefault();
    },
  }), []);
}
