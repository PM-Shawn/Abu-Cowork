import { methods } from '@abu/protocol';
import { expect, it } from 'vitest';
import request from '../../../protocol/fixtures/v1/backup.setKey.request.json';
import { MethodRouter, type MethodContext } from '../link/session';
import { getSetting } from '../store/settings';
import { testStore } from '../testing/fixtures';
import { registerBackupSettings } from './auto';

it('installs the v1 proposed recipient on first setup and issues an encrypted challenge on replacement', async () => {
  const { store, dispose } = testStore();
  try {
    const router = new MethodRouter();
    registerBackupSettings(router, store);
    const schema = methods['backup.setKey'];
    const params = schema.params.parse(request.params);
    const context = { device: { deviceId: 'desktop', type: 'desktop' } } as MethodContext;
    const submit = async (clientRequestId: string) => {
      const input = { ...params, clientRequestId };
      const prepared = await router.preparation('backup.setKey')!(input as never, context);
      return schema.result.parse(await router.get('backup.setKey')!(input, { ...context, prepared }));
    };
    expect(await submit(params.clientRequestId)).toEqual({ ok: true });
    expect(getSetting(store, 'backupRecipient')).toBe(params.recipient);
    expect(await submit('00000000-0000-4000-8000-000000000223')).toEqual({ challenge: expect.any(String), identityFile: params.identityFile });
  } finally { dispose(); }
});
