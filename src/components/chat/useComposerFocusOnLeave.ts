import { useEffect } from 'react';
import { focusComposerAfterPageChange } from './composerFocus';

// An answered card leaves with the button that had the focus. The next card of the conversation
// takes the focus as it appears; when none does, the message field has it one frame later.
export function useComposerFocusOnLeave(): void {
  useEffect(() => () => { focusComposerAfterPageChange(); }, []);
}
