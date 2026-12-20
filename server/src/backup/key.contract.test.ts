import { methods, RpcErrorCode } from '@abu/protocol';
import { Decrypter, Encrypter, generateX25519Identity, identityToRecipient } from 'age-encryption';
import { describe, expect, it, onTestFinished } from 'vitest';
import request from '../../../protocol/fixtures/v1/backup.setKey.request.json';
import { MethodRouter, type MethodContext } from '../link/session';
import { registerDevice } from '../store/devices';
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

describe('backup password replacement', () => {
  const invalid = { code: RpcErrorCode.invalidParams };
  const conflict = { code: RpcErrorCode.requestConflict };
  async function setup() {
    const { store, clock, dispose } = testStore();
    onTestFinished(dispose);
    const router = new MethodRouter();
    registerBackupSettings(router, store);
    const desktop = (name: string) => ({ device: registerDevice(store, {
      name, publicKey: name, type: 'desktop', appVersion: '1', protocolVersion: 1,
    }) }) as MethodContext;
    const home = desktop('Home'), office = desktop('Office');
    const method = methods['backup.setKey'];
    const prepare = async (context: MethodContext, params: object) => {
      const input = method.params.parse({ ...params, clientRequestId: request.params.clientRequestId });
      const prepared = await router.preparation('backup.setKey')!(input as never, context);
      return async () => method.result.parse(await router.get('backup.setKey')!(input, { ...context, prepared }));
    };
    const submit = async (context: MethodContext, params: object) => (await prepare(context, params))();
    const key = async () => {
      const identity = await generateX25519Identity();
      const writer = new Encrypter();
      writer.setPassphrase('backup password');
      writer.setScryptWorkFactor(10);
      const identityFile = Buffer.from(await writer.encrypt(identity)).toString('base64');
      return { identity, params: { recipient: await identityToRecipient(identity), identityFile } };
    };
    const initial = await key(), next = await key(), other = await key();
    await submit(home, { ...initial.params, stage: 'challenge' });
    const answer = async (device: MethodContext, target: typeof next, current = initial) => {
      const offer = await submit(device, { ...target.params, stage: 'challenge' });
      if (!('challenge' in offer)) throw new Error('Expected a password challenge');
      const reader = new Decrypter();
      reader.addIdentity(current.identity);
      const proof = Buffer.from(await reader.decrypt(Buffer.from(offer.challenge, 'base64'))).toString('base64');
      return { ...target.params, proof };
    };
    return { home, office, initial, next, other, prepare, submit, answer, store, clock };
  }

  it('a late proof consumes the newer challenge on the same desktop', async () => {
    const { home, initial, next, answer, submit, store } = await setup();
    const first = await answer(home, next);
    const second = await answer(home, next);
    await expect(submit(home, first)).rejects.toMatchObject(invalid);
    await expect(submit(home, second)).rejects.toMatchObject(invalid);
    expect(getSetting(store, 'backupRecipient')).toBe(initial.params.recipient);
  });

  it('rejects a challenge if another desktop changes the key during preparation', async () => {
    const { home, office, next, other, prepare, submit, answer, store } = await setup();
    const finish = await prepare(home, { ...next.params, stage: 'challenge' });
    await expect(submit(office, await answer(office, other))).resolves.toEqual({ ok: true });
    await expect(finish()).rejects.toMatchObject(conflict);
    expect(getSetting(store, 'backupRecipient')).toBe(other.params.recipient);
  });

  it('rejects a pending proof even when the original key becomes current again', async () => {
    const { home, office, initial, next, other, submit, answer, store } = await setup();
    const pending = await answer(home, next);
    await expect(submit(office, await answer(office, other))).resolves.toEqual({ ok: true });
    await expect(submit(office, await answer(office, initial, other))).resolves.toEqual({ ok: true });
    await expect(submit(home, pending)).rejects.toMatchObject(conflict);
    await expect(submit(home, pending)).rejects.toMatchObject(invalid);
    expect(getSetting(store, 'backupRecipient')).toBe(initial.params.recipient);
  });

  it('distinguishes an expired or mismatched proof from a password changed by another desktop', async () => {
    const { home, office, next, other, submit, answer, store, clock } = await setup();
    const expired = await answer(home, next);
    clock.advance(300_000);
    await expect(submit(home, expired)).rejects.toMatchObject(invalid);
    const mismatched = await answer(home, next);
    await expect(submit(home, { ...mismatched, ...other.params })).rejects.toMatchObject(invalid);
    await expect(submit(home, mismatched)).rejects.toMatchObject(invalid);
    const pending = await answer(home, next);
    const winner = await answer(office, other);
    await expect(submit(office, winner)).resolves.toEqual({ ok: true });
    await expect(submit(home, pending)).rejects.toMatchObject(conflict);
    await expect(submit(home, pending)).rejects.toMatchObject(invalid);
    expect(getSetting(store, 'backupRecipient')).toBe(other.params.recipient);
  });
});
