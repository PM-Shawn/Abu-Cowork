import type { EventEmitter } from 'node:events';

export interface PopupContents extends EventEmitter {
  id: number;
  getURL(): string;
  isDestroyed(): boolean;
}
export interface PopupOwner { key: string; conversationId: string; runKey: string }
export interface PopupTicket {
  source: PopupContents;
  owner: PopupOwner;
  origin: string | null;
  signal?: AbortSignal;
  valid(): boolean;
}
export interface BrowserPopupPolicy {
  beginAction(contents: PopupContents, options: { owner: PopupOwner; origin: string | null;
    signal: AbortSignal; isCurrent(): boolean }): { readonly blocked: boolean; readonly message: string; end(): void };
  request(contents: PopupContents, url: string): PopupTicket | null;
  attach(contents: PopupContents, ticket: PopupTicket): void;
  rejectChild(contents: PopupContents): void;
  /** The one action running on `contents` may still open its window. */
  canActivate(contents: PopupContents): boolean;
  /** Blocks the popup of the actions running on `contents`. */
  deny(contents: PopupContents, message?: string): null;
  permitsRequest(contentsId: number, url: string, resourceType?: string): boolean;
  approvedNavigation(contents: PopupContents, url: string): void;
  documentChanged(contents: PopupContents): void;
  wasBlocked(contents: PopupContents): boolean;
}
export const POPUP_BLOCKED: string;
export function createBrowserPopupPolicy(options: { originOf(url: string): string | null;
  onBlocked?(contents: PopupContents): void }): BrowserPopupPolicy;
