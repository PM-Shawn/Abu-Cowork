import { describe, it, expect, vi } from 'vitest';
import type { ToolExecutionContext } from '@/types';
import type { ToolFileAccess } from '@/core/tools/fileOperation';
import { readOffice } from './officeRead';
import { unpackOffice } from './officeUnpack';

vi.mock('./officeUnpack', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./officeUnpack')>()),
  unpackOffice: vi.fn(),
}));

/** Enough to pass for a zip container; the unpacking itself is the mock. */
const ZIP_START = new Uint8Array([0x50, 0x4b, 3, 4, 0, 0, 0, 0]);

const context = (): ToolExecutionContext => ({
  files: { readFile: vi.fn().mockResolvedValue(ZIP_START) } as unknown as ToolFileAccess,
});

const params = { pages: null, region: null, rotate: 0 as const, imageIndex: null, textOffset: 0 };

describe('readOffice: what an error from the unpacking becomes', () => {
  it('calls the file damaged for an error fflate raises about the zip data (an Error with a numeric code)', async () => {
    vi.mocked(unpackOffice).mockRejectedValueOnce(Object.assign(new Error('invalid zip data'), { code: 13 }));
    expect(await readOffice('/d/a.docx', params, context())).toEqual({
      kind: 'done',
      result: expect.stringMatching(/^Error: The file could not be opened as an Office document \(invalid zip data\)\. It may be damaged/),
    });
  });

  it('lets any other error through instead of calling the file damaged', async () => {
    vi.mocked(unpackOffice).mockRejectedValueOnce(new TypeError('filter is not a function'));
    await expect(readOffice('/d/a.docx', params, context())).rejects.toThrow(new TypeError('filter is not a function'));
  });
});
