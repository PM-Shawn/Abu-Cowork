import { it, expect, vi } from 'vitest';
import { createHttpConnectionHandler } from './https';

it('finishes a forwarded stream whose browser handler failed', async () => {
  const stream = {
    read: async () => Buffer.from('{"remoteAddr":"127.0.0.1"}\n'),
    finish: vi.fn(async () => {}),
  };
  const acceptBi = vi.fn().mockResolvedValueOnce(stream).mockRejectedValue(new Error('listener closed'));
  const serve = createHttpConnectionHandler(() => async () => { throw new Error('browser failed'); });
  await expect(serve({ acceptBi } as never)).rejects.toThrow('listener closed');
  expect(stream.finish).toHaveBeenCalledOnce();
});
