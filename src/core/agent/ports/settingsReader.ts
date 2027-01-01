import { readConfirmedBrowserPermissionConfig, useSettingsStore, type SettingsState } from '@/stores/settingsStore';
import { createPortSlot } from './portSlot';
import type { SettingsReader } from './settingsReaderTypes';
export type { SettingsReader } from './settingsReaderTypes';

/** Default in-process implementation over the Zustand store's synchronous
 *  getState(). This is the seam a future out-of-process agent runtime
 *  (headless Node sidecar) would replace with an IPC/RPC-backed
 *  implementation.
 *
 *  The snapshot is a shallow copy with all function-valued properties
 *  (store actions) stripped. `getState()` actually returns the full
 *  `SettingsStore` (state + actions); returning it as-is would smuggle
 *  invisible bound methods past the `SettingsState` label — harmless
 *  in-process, but methods cannot cross a process boundary, so an
 *  IPC-backed reader would return a structurally different object. Strip
 *  here so both readers return the same data-only shape from day one.
 *  Shallow copy keeps nested references (e.g. `activeModel`) identical
 *  across snapshots, so reference comparisons against store-derived
 *  values keep working. Browser permissions are the exception: confirmed
 *  storage replaces optimistic state on every read. SettingsState has no function-valued data fields
 *  (verified), so the typeof filter cannot drop real data. */
export function createInProcessSettingsReader(): SettingsReader {
  // Ordinary settings follow Zustand identity. Permission authority is read
  // from confirmed storage on EVERY call: another window can revoke access
  // before its storage event reaches this renderer, even with a lower revision.
  let lastState: ReturnType<typeof useSettingsStore.getState> | undefined;
  let lastSnapshot: Readonly<SettingsState> | undefined;
  let lastPermissionKey: string | undefined;

  return {
    getSnapshot: () => {
      const state = useSettingsStore.getState();
      const confirmedPermissions = readConfirmedBrowserPermissionConfig(state);
      const permissionKey = JSON.stringify(confirmedPermissions);
      if (state === lastState && lastSnapshot !== undefined && permissionKey === lastPermissionKey) {
        return lastSnapshot;
      }

      const full = state as unknown as Record<string, unknown>;
      const snapshot: Record<string, unknown> = {};
      for (const key of Object.keys(full)) {
        if (typeof full[key] !== 'function') snapshot[key] = full[key];
      }

      snapshot.browserPermissionConfigV2 = confirmedPermissions;
      lastPermissionKey = permissionKey;
      lastState = state;
      lastSnapshot = snapshot as Readonly<SettingsState>;
      return lastSnapshot;
    },
  };
}

/** Module-level slot for the app-wide default SettingsReader — see
 *  `portSlot.ts` for the shared get/set/swap-hook contract every port in
 *  this directory follows. All core/ callers that don't receive an
 *  explicit reader via options should go through `getSettingsReader()`
 *  instead of constructing their own in-process reader, so there's a
 *  single seam to flip when the headless Node runtime starts up (see
 *  `setSettingsReader`). */
const slot = createPortSlot<SettingsReader>(createInProcessSettingsReader);

export function getSettingsReader(): SettingsReader {
  return slot.get();
}

export function setSettingsReader(reader: SettingsReader): void {
  slot.set(reader);
}
