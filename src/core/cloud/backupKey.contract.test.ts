import { methods } from '@abu/protocol';
import { expect, it, vi } from 'vitest';
import offer from '../../../protocol/fixtures/v1/backup.setKey.response.json';
import { uint8ArrayToBase64 } from '@/utils/base64';
import { setComputerBackupPassword } from './backupKey';
import { installBackupKeyWorker } from '@/test/backupKeyWorker';

installBackupKeyWorker();

it('answers the v1 server challenge with the old password and the same proposed recipient', async () => {
  const method = methods['backup.setKey'];
  const call = vi.fn().mockResolvedValueOnce(method.result.parse(offer.result)).mockResolvedValueOnce({ ok: true });
  expect(await setComputerBackupPassword({ call }, 'replacement password', async () => 'old fixture password')).toBe(true);
  const [[name, first], [, second]] = call.mock.calls;
  expect(name).toBe('backup.setKey');
  expect(method.params.parse(first)).toMatchObject({ stage: 'challenge' });
  expect(method.params.parse(second)).toEqual({
    recipient: first.recipient, identityFile: first.identityFile, clientRequestId: expect.any(String),
    proof: uint8ArrayToBase64(new Uint8Array(32).fill(7)),
  });
  expect(second.clientRequestId).not.toBe(first.clientRequestId);
}, 60000);
