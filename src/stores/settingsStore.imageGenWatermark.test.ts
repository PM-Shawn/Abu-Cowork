import { describe, it, expect, vi } from 'vitest';
import { createBrowserPermissionConfig } from '@/core/permissions/browserPermissionConfig';
import { useSettingsStore } from './settingsStore';

async function migrate(state: Record<string, unknown>, version: number) {
  return (await useSettingsStore.persist.getOptions().migrate!(state, version)) as Record<string, unknown>;
}

describe('V56 image-generation watermark setting', () => {
  it('turns the watermark on for a store saved before the setting existed', async () => {
    const migrated = await migrate({ imageGeneration: { backends: [] } }, 55);
    expect(migrated.imageGeneration).toEqual({ backends: [], watermark: true });
  });

  it('keeps a choice saved at V56 or later', async () => {
    const migrated = await migrate({ imageGeneration: { backends: [], watermark: false } }, 56);
    expect(migrated.imageGeneration).toEqual({ backends: [], watermark: false });
  });

  // An older build that opens a V56 store writes it back under 55, so the step runs again
  // on the next start of this build: it must not turn a saved "off" back on.
  it('keeps a watermark that was turned off when a store written back by an older build is migrated again', async () => {
    const migrated = await migrate({ imageGeneration: { backends: [], watermark: false } }, 55);
    expect(migrated.imageGeneration).toEqual({ backends: [], watermark: false });
  });

  it('does not invent image settings that were never saved', async () => {
    const migrated = await migrate({}, 55);
    expect(migrated.imageGeneration).toBeUndefined();
  });

  it('writes a V55 store back at version 56 with the watermark on, and keeps a later choice to turn it off', async () => {
    // The settings store saves under a web lock; run each save as soon as it is asked for.
    let queue: Promise<unknown> = Promise.resolve();
    vi.stubGlobal('navigator', {
      locks: {
        request: (_name: string, callback: () => unknown) => {
          queue = queue.then(callback);
          return queue;
        },
      },
    });
    try {
      localStorage.setItem('abu-settings', JSON.stringify({
        version: 55,
        state: { imageGeneration: { backends: [] }, browserPermissionConfigV2: createBrowserPermissionConfig() },
      }));
      await useSettingsStore.persist.rehydrate();
      await queue;
      const upgraded = JSON.parse(localStorage.getItem('abu-settings')!);
      expect(upgraded.version).toBe(56);
      expect(upgraded.state.imageGeneration).toEqual({ backends: [], watermark: true });

      useSettingsStore.getState().setImageGenWatermark(false);
      await queue;
      await useSettingsStore.persist.rehydrate();
      await queue;
      const reopened = JSON.parse(localStorage.getItem('abu-settings')!);
      expect(reopened.version).toBe(56);
      expect(reopened.state.imageGeneration.watermark).toBe(false);
      expect(useSettingsStore.getState().imageGeneration.watermark).toBe(false);
    } finally {
      useSettingsStore.getState().setImageGenWatermark(true);
      await queue;
      vi.unstubAllGlobals();
      localStorage.removeItem('abu-settings');
    }
  });

  it('defaults on and is changed by setImageGenWatermark', () => {
    expect(useSettingsStore.getState().imageGeneration.watermark).not.toBe(false);
    useSettingsStore.getState().setImageGenWatermark(false);
    expect(useSettingsStore.getState().imageGeneration.watermark).toBe(false);
    useSettingsStore.getState().setImageGenWatermark(true);
  });
});
