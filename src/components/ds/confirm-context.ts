import { createContext, useContext, type ReactNode } from 'react';

export interface ConfirmOptions {
  title: string;
  // Words, or an element when part of the message needs its own look (an address shown in the code font).
  message?: ReactNode;
  // The specific action, e.g. "Delete" — never "OK".
  confirmLabel: string;
  // The cancelling button when it is an action of its own, e.g. "Keep waiting"; "Cancel" by default.
  cancelLabel?: string;
  tone?: 'default' | 'danger';
}

export type Confirm = (options: ConfirmOptions) => Promise<boolean>;

export const ConfirmContext = createContext<Confirm | null>(null);

// Replaces window.confirm(): resolves true when the user picks the action, false on
// Cancel, Escape, or when another confirmation replaces this one.
export function useConfirm(): Confirm {
  const confirm = useContext(ConfirmContext);
  if (!confirm) throw new Error('useConfirm() must be called inside <DesignSystemProvider>.');
  return confirm;
}
