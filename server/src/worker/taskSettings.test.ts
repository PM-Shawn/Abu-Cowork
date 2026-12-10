import { describe, expect, it } from 'vitest';
import { TASK_PREFERENCE_KEYS } from '@abu/protocol';
import { takeTaskSettings } from './taskSettings';

describe('takeTaskSettings', () => {
  it('keeps the model services and the preference keys the server takes, and drops every other key', () => {
    const providers = [{ id: 'p', apiKey: 'k' }];
    const preferences = Object.fromEntries(TASK_PREFERENCE_KEYS.map((key) => [key, `value of ${key}`]));
    expect(takeTaskSettings({ ...preferences, providers, sandboxEnabled: true, mcpServers: { x: {} }, anything: 1 }))
      .toEqual({ ...preferences, providers });
  });

  it('leaves out a preference key the settings do not carry', () => {
    expect(takeTaskSettings({ language: 'en-US', providers: [] })).toEqual({ language: 'en-US', providers: [] });
  });
});
