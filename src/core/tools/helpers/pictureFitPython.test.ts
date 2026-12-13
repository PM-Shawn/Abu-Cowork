import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import { getLanguageSetting, setLanguage } from '@/i18n';
import { fitPictureWithPython } from './pictureFitPython';
import { TaskCommandAbortedError } from './scopedCommand';

const step = { width: 2000, format: 'same', quality: 85 } as const;
const fit = () => fitPictureWithPython('/d/plan.png', step, 1_000_000, undefined);
const answer = (stdout: string, code = 0, stderr = '') => ({ code, stdout, stderr });

describe('fitPictureWithPython', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  it('gives the fitted bytes, or says the result is over the limit', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(answer(`{"ok":true,"data":"${btoa('PNG!')}"}`));
    expect(await fit()).toEqual({ status: 'ok', bytes: new Uint8Array([0x50, 0x4e, 0x47, 0x21]) });
    vi.mocked(invoke).mockResolvedValueOnce(answer('{"ok":true,"over":1500000}'));
    expect(await fit()).toEqual({ status: 'over' });
  });

  it('answers "failed" for one thing: the program ran and Pillow could not open the picture', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(answer('{"ok":false,"error":"UnidentifiedImageError"}'));
    expect(await fit()).toEqual({ status: 'failed' });
  });

  it('throws when the command could not be started (the host rejects it)', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error('run_argv_command is not available'));
    await expect(fit()).rejects.toThrow('run_argv_command is not available');
  });

  it('throws the abort of a stopped task as it is', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new TaskCommandAbortedError());
    await expect(fit()).rejects.toBeInstanceOf(TaskCommandAbortedError);
  });

  it.each([
    ['Python is not there', answer('', 127, 'python3: command not found'), 'Python was not found'],
    ['Pillow is not there', answer('', 1, "Traceback (most recent call last):\n  File \"<string>\", line 2, in <module>\nModuleNotFoundError: No module named 'PIL'"), 'the Python library "PIL" is missing'],
    ['the program raised past the opening of the picture', answer('', 1, 'Traceback (most recent call last):\n  File "<string>", line 30, in <module>\nOSError: encoder error -2 when writing image file'), 'OSError: encoder error -2 when writing image file'],
    ['the program was killed, with nothing on stderr', answer('', -1, ''), 'exit code -1'],
  ])('throws when the exit code is not 0: %s', async (_label, output, detail) => {
    vi.mocked(invoke).mockResolvedValueOnce(output);
    const failure = await fit().then(() => null, (err: Error) => err);
    expect(failure?.message).toMatch(/^The picture encoder \(the bundled Python\) failed \(.+\)\. This is a fault in the encoder, not a sign that the picture is damaged\.$/s);
    expect(failure?.message).toContain(detail);
  });

  it('keeps the user\'s folders out of the error', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(answer('', 1, 'Traceback (most recent call last):\n  File "/Users/zhangsan/Library/阿布/python/lib/PIL/Image.py", line 3\nMemoryError'));
    const failure = await fit().then(() => null, (err: Error) => err);
    expect(failure?.message).toContain('MemoryError');
    expect(failure?.message).not.toContain('zhangsan');
  });

  it.each([
    ['text that is not JSON', 'Fitted 1 picture', 'printed an answer that is not JSON'],
    ['output cut off', '{"ok":true,"data":"iVBORw0KGgo', 'printed an answer that is not JSON'],
    ['nothing', '', 'printed an answer that is not JSON'],
    ['JSON of another form', '{"ok":true}', 'printed an answer of an unknown form'],
    ['JSON that is no object', '[]', 'printed an answer of an unknown form'],
  ])('throws when the output cannot be read: %s', async (_label, stdout, message) => {
    vi.mocked(invoke).mockResolvedValueOnce(answer(stdout));
    await expect(fit()).rejects.toThrow(message);
  });

  it('throws when the command gives no output record', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(null);
    await expect(fit()).rejects.toThrow('gave no answer');
  });
});

describe('fitPictureWithPython in the user\'s language', () => {
  let previous: ReturnType<typeof getLanguageSetting>;
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    previous = getLanguageSetting();
    setLanguage('zh-CN');
  });
  afterEach(() => setLanguage(previous));

  it.each([
    ['the program was killed, with nothing on stderr', answer('', -1, ''), '退出码 -1'],
    ['text that is not JSON', answer('Fitted 1 picture'), '返回的内容不是 JSON'],
    ['JSON of another form', answer('{"ok":true}'), '返回的内容格式无法识别'],
    ['no output record', null, '没有返回结果'],
    // What the program printed itself stays as it printed it.
    ['the program raised', answer('', 1, 'OSError: encoder error -2 when writing image file'), 'OSError: encoder error -2 when writing image file'],
  ])('says the fixed note of a fault in Chinese: %s', async (_label, output, detail) => {
    vi.mocked(invoke).mockResolvedValueOnce(output);
    await expect(fit()).rejects.toThrow(`图片编码器（内置 Python）出错了（${detail}）。这是编码器自身的故障，不代表图片已损坏。`);
  });
});
