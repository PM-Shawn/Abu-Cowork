import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { invoke } from '@tauri-apps/api/core';
import type { ToolExecutionContext } from '@/types';
import type { ToolFileAccess } from '@/core/tools/fileOperation';
import { TaskCommandAbortedError } from '../helpers/scopedCommand';
import { getLanguageSetting, setLanguage } from '@/i18n';
import { cleanProbeDetail, DOCUMENT_PROBE_SCRIPT, isDocumentProbeCommand, PROCESSOR_MAX_INPUT_BYTES, readerDefect, runDocumentProbe, tooLargeError } from './documentProbe';

/** Electron's file processor validates every argument at this many characters. */
const PROCESSOR_ARGUMENT_LIMIT = 32_768;

describe('DOCUMENT_PROBE_SCRIPT', () => {
  it('fits one processor argument with room for the Windows quoting of its quotes', () => {
    const quotes = DOCUMENT_PROBE_SCRIPT.split('"').length - 1;
    expect(DOCUMENT_PROBE_SCRIPT.length + quotes).toBeLessThan(PROCESSOR_ARGUMENT_LIMIT / 2);
  });

  it('holds no backtick and no template interpolation', () => {
    expect(DOCUMENT_PROBE_SCRIPT).not.toContain('`');
    expect(DOCUMENT_PROBE_SCRIPT).not.toContain('${');
  });

  it('reads the file from its last argument and answers every operation', () => {
    expect(DOCUMENT_PROBE_SCRIPT).toContain('OP, O, SRC = A[1], json.loads(A[2] or \'{}\'), A[3]');
    for (const operation of ['pdf-read', 'pdf-view', 'image-view', 'office-image']) {
      expect(DOCUMENT_PROBE_SCRIPT).toContain(`'${operation}'`);
    }
  });

  it('writes no file', () => {
    expect(DOCUMENT_PROBE_SCRIPT).not.toMatch(/open\([^)]*['"]w/);
    expect(DOCUMENT_PROBE_SCRIPT).not.toMatch(/\.save\(\s*(?!b\b)/);
  });
});

describe('runDocumentProbe', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  const answer = (stdout: string, code = 0, stderr = '') => ({ code, stdout, stderr });

  it('returns the parsed answer', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(answer('{"ok":true,"pages":3}'));
    expect(await runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, undefined))
      .toEqual({ status: 'ok', value: { ok: true, pages: 3 } });
  });

  it('passes the operation and the options as separate arguments, and the path last', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(answer('{"ok":true}'));
    await runDocumentProbe('/tmp/a b.pdf', 'pdf-view', { page: 2 }, undefined);
    const [command, payload] = vi.mocked(invoke).mock.calls[0] as [string, { program: string; args: string[]; timeout: number }];
    expect(command).toBe('run_argv_command');
    expect(payload.args).toEqual(['-c', DOCUMENT_PROBE_SCRIPT, 'pdf-view', '{"page":2}', '/tmp/a b.pdf']);
    expect(payload.timeout).toBe(30);
  });

  it('hands the file to the host processor as its own argument when the operation owns file access', async () => {
    const runProcessor = vi.fn().mockResolvedValue(answer('{"ok":true}'));
    const stat = vi.fn().mockResolvedValue({ size: 1024 });
    const context = { files: { runProcessor, stat } as unknown as ToolFileAccess } as ToolExecutionContext;
    await runDocumentProbe('/tmp/a.png', 'image-view', { rotate: 90 }, context);
    expect(runProcessor).toHaveBeenCalledWith('/tmp/a.png', 'python3', ['-c', DOCUMENT_PROBE_SCRIPT, 'image-view', '{"rotate":90}', null]);
    expect(invoke).not.toHaveBeenCalled();
  });

  it('reports what the program said about the file', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(answer('{"ok":false,"error":"ValueError","message":"page 9 does not exist"}'));
    expect(await runDocumentProbe('/tmp/a.pdf', 'pdf-view', {}, undefined))
      .toEqual({ status: 'failed', error: 'ValueError', message: 'page 9 does not exist' });
  });

  it.each([
    ['Python is not there', answer('', 127, 'python3: command not found'), 'Python was not found'],
    ['Python is not there, said by a Chinese Windows shell', answer('', 9009, "'python' 不是内部或外部命令，也不是可运行的程序\r\n或批处理文件。"), "'python' 不是内部或外部命令"],
    ['a library is not there', answer('', 1, "Traceback (most recent call last):\n  File \"<string>\", line 2, in <module>\nModuleNotFoundError: No module named 'pypdfium2'"), 'the Python library "pypdfium2" is missing'],
    ['the program crashed', answer('', -11, 'Segmentation fault'), 'Segmentation fault'],
    ['the program raised outside its own handling', answer('', 1, 'Traceback (most recent call last):\n  File "<string>", line 9, in <module>\nImportError: cannot import name emit'), 'ImportError: cannot import name emit'],
    ['the program was killed, with nothing on stderr', answer('', -1, ''), 'exit code -1'],
  ])('throws when the exit code is not 0: %s', async (_label, output, detail) => {
    vi.mocked(invoke).mockResolvedValueOnce(output);
    const failure = await runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, undefined).then(() => null, (err: Error) => err);
    expect(failure?.message).toMatch(/^The document reader \(the bundled Python\) failed \(.+\)\. This is a fault in the reader, not a sign that the file is damaged\.$/s);
    expect(failure?.message).toContain(detail);
  });

  it('throws when the program reports that a library could not be imported', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(answer('{"ok":false,"error":"ModuleNotFoundError","message":"No module named \'pypdfium2\'"}'));
    await expect(runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, undefined))
      .rejects.toThrow('The document reader (the bundled Python) failed (the Python library "pypdfium2" is missing). This is a fault in the reader, not a sign that the file is damaged.');
  });

  it.each([
    ['text that is not JSON', 'Read 3 pages', 'printed an answer that is not JSON'],
    ['output cut off without the host\'s mark', '{"ok":true,"list":[', 'printed an answer that is not JSON'],
    ['nothing', '', 'printed an answer that is not JSON'],
    ['JSON that is no object', '7', 'printed an answer of an unknown form'],
  ])('throws when the output cannot be read: %s', async (_label, stdout, message) => {
    vi.mocked(invoke).mockResolvedValueOnce(answer(stdout));
    await expect(runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, undefined)).rejects.toThrow(message);
  });

  it('throws when the command gives no output record', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(null);
    await expect(runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, undefined)).rejects.toThrow('gave no answer');
  });

  it('answers "limit" for the two limits a smaller request stays under: the host\'s time limit and its output limit', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(answer('', -1, 'partial\n[Command timed out after 30s and was killed]'));
    expect(await runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, undefined))
      .toEqual({ status: 'limit', detail: 'it ran for more than 30 seconds' });

    vi.mocked(invoke).mockResolvedValueOnce(answer('{"ok":true,"list":[\n[truncated: output too large]'));
    expect(await runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, undefined))
      .toEqual({ status: 'limit', detail: 'its answer was larger than a command may print' });
  });

  it('says a file over the processor\'s input limit is too large, before starting anything', async () => {
    const runProcessor = vi.fn();
    const stat = vi.fn().mockResolvedValue({ size: PROCESSOR_MAX_INPUT_BYTES + 3 * 1024 * 1024 });
    const context = { files: { runProcessor, stat } as unknown as ToolFileAccess } as ToolExecutionContext;
    expect(await runDocumentProbe('/tmp/scan.pdf', 'pdf-read', {}, context))
      .toEqual({ status: 'tooLarge', bytes: PROCESSOR_MAX_INPUT_BYTES + 3 * 1024 * 1024, limit: PROCESSOR_MAX_INPUT_BYTES });
    expect(runProcessor).not.toHaveBeenCalled();
    expect(tooLargeError('scan.pdf', 70_254_592, PROCESSOR_MAX_INPUT_BYTES))
      .toBe('Error: scan.pdf is too large for the document reader (67 MB; the limit is 64 MB). A smaller copy can be read: fewer pages, or scanned at a lower resolution.');
  });

  it('keeps the user\'s folders out of what it says went wrong', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(answer('', 1, 'Traceback (most recent call last):\n  File "/Users/zhangsan/Library/阿布/python/lib/site.py", line 3\nRuntimeError: boom in /Users/zhangsan/Desktop/a.pdf'));
    const crashed = await runDocumentProbe('/Users/zhangsan/Desktop/a.pdf', 'pdf-read', {}, undefined).then(() => null, (err: Error) => err);
    expect(crashed?.message).toContain('RuntimeError: boom in');
    expect(crashed?.message).not.toContain('zhangsan');
    vi.mocked(invoke).mockResolvedValueOnce(answer('{"ok":false,"error":"UnidentifiedImageError","message":"cannot identify image file \'C:\\\\Users\\\\张三\\\\a.png\'"}'));
    expect(JSON.stringify(await runDocumentProbe('C:\\Users\\张三\\a.png', 'image-view', {}, undefined))).not.toContain('张三');
  });

  it('lets a host failure through as the error it is', async () => {
    const stat = vi.fn().mockResolvedValue({ size: 1024 });
    const context = (runProcessor: unknown) => ({ files: { runProcessor, stat } as unknown as ToolFileAccess } as ToolExecutionContext);
    await expect(runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, context(vi.fn().mockRejectedValue(new Error('transport closed')))))
      .rejects.toThrow('transport closed');
    vi.mocked(invoke).mockRejectedValueOnce(new TypeError('args is not iterable'));
    await expect(runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, undefined)).rejects.toThrow(new TypeError('args is not iterable'));
    const noStat = { files: { runProcessor: vi.fn(), stat: vi.fn().mockRejectedValue(new Error('EACCES: permission denied')) } as unknown as ToolFileAccess } as ToolExecutionContext;
    await expect(runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, noStat)).rejects.toThrow('EACCES: permission denied');
  });

  it('reports a task stopped while the command was starting as aborted', async () => {
    const stat = vi.fn().mockResolvedValue({ size: 1024 });
    const runProcessor = vi.fn().mockRejectedValue(new TaskCommandAbortedError());
    const context = { files: { runProcessor, stat } as unknown as ToolFileAccess } as ToolExecutionContext;
    expect(await runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, context)).toEqual({ status: 'aborted' });
  });

  it('reports an abort that happened while the program ran', async () => {
    const controller = new AbortController();
    vi.mocked(invoke).mockImplementationOnce(async () => {
      controller.abort();
      return answer('', -1, '[Command aborted]');
    });
    expect(await runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, { abortSignal: controller.signal }))
      .toEqual({ status: 'aborted' });
  });
});

describe('runDocumentProbe in the user\'s language', () => {
  const answer = (stdout: string, code = 0, stderr = '') => ({ code, stdout, stderr });
  let previous: ReturnType<typeof getLanguageSetting>;
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    previous = getLanguageSetting();
    setLanguage('zh-CN');
  });
  afterEach(() => setLanguage(previous));

  it.each([
    ['Python is not there', answer('', 127, 'python3: command not found'), '找不到 Python'],
    ['a library is not there', answer('', 1, "ModuleNotFoundError: No module named 'pypdfium2'"), '缺少 Python 库“pypdfium2”'],
    ['the program was killed, with nothing on stderr', answer('', -1, ''), '退出码 -1'],
    ['text that is not JSON', answer('Read 3 pages'), '返回的内容不是 JSON'],
    ['JSON that is no object', answer('7'), '返回的内容格式无法识别'],
    ['no output record', null, '没有返回结果'],
    // What the program printed itself stays as it printed it.
    ['the program crashed', answer('', -11, 'Segmentation fault'), 'Segmentation fault'],
  ])('says the fixed note of a fault in Chinese: %s', async (_label, output, detail) => {
    vi.mocked(invoke).mockResolvedValueOnce(output);
    await expect(runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, undefined))
      .rejects.toThrow(`文档读取器（内置 Python）出错了（${detail}）。这是读取器自身的故障，不代表文件已损坏。`);
  });

  it('says an exception the program reported in the same sentence, the exception as it printed it', () => {
    expect(readerDefect({ error: 'TypeError', message: "'>' not supported" }).message)
      .toBe("文档读取器（内置 Python）出错了（TypeError: '>' not supported）。这是读取器自身的故障，不代表文件已损坏。");
    expect(readerDefect({ error: 'UnidentifiedImageError', message: '' }).message)
      .toBe('文档读取器（内置 Python）出错了（UnidentifiedImageError）。这是读取器自身的故障，不代表文件已损坏。');
  });

  it('says the two limits in Chinese', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(answer('', -1, 'partial\n[Command timed out after 30s and was killed]'));
    expect(await runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, undefined)).toEqual({ status: 'limit', detail: '运行超过了 30 秒' });
    vi.mocked(invoke).mockResolvedValueOnce(answer('{"ok":true,"list":[\n[truncated: output too large]'));
    expect(await runDocumentProbe('/tmp/a.pdf', 'pdf-read', {}, undefined)).toEqual({ status: 'limit', detail: '返回的内容超过了一条命令能输出的上限' });
  });
});

describe('cleanProbeDetail', () => {
  it('says which library is missing, or that Python was not found, without the folders it was looked for in', () => {
    expect(cleanProbeDetail("No module named 'pypdfium2'")).toBe('the Python library "pypdfium2" is missing');
    expect(cleanProbeDetail('No module named PIL.Image')).toBe('the Python library "PIL" is missing');
    expect(cleanProbeDetail('python3: command not found')).toBe('Python was not found');
    expect(cleanProbeDetail('/Users/zhangsan/Library/Application Support/阿布/python/bin/python3: No such file or directory')).toBe('Python was not found');
    expect(cleanProbeDetail("'python' is not recognized as an internal or external command,")).toBe('Python was not found');
    expect(cleanProbeDetail('spawn /Users/zhangsan/.abu/python3 ENOENT')).toBe('Python was not found');
    // A folder name with a space in it must not leave its second half in the message.
    expect(cleanProbeDetail('spawn /Users/zhang san/.abu/python3 ENOENT')).toBe('Python was not found');
    expect(cleanProbeDetail('spawn C:\\Users\\Zhang San\\AppData\\Local\\Abu\\python.exe ENOENT')).toBe('Python was not found');
  });

  it('redacts the paths of any other message and keeps the rest', () => {
    expect(cleanProbeDetail('Failed to load document (PDFium: Data format error).')).toBe('Failed to load document (PDFium: Data format error).');
    const redacted = cleanProbeDetail('FileNotFoundError: [Errno 2] No such file or directory: /home/zhangsan/a.pdf');
    expect(redacted).not.toContain('zhangsan');
    expect(redacted).toContain('FileNotFoundError');
  });
});

describe('isDocumentProbeCommand', () => {
  const probe = (fields: Record<string, unknown> = {}, argv: unknown[] = ['-c', DOCUMENT_PROBE_SCRIPT, 'office-image', '{"parts":["word/media/image1.png"]}', '/Users/me/a.docx']) => ({
    program: 'python3', args: argv, timeout: 30, commandId: 'view-office-image-1', ...fields,
  });

  it('accepts the probe program, unchanged, for the operations named', () => {
    expect(isDocumentProbeCommand(probe(), ['office-image'])).toBe(true);
    const { commandId: _commandId, ...withoutId } = probe();
    expect(isDocumentProbeCommand(withoutId, ['office-image'])).toBe(true);
  });

  it.each([
    ['another operation', probe({}, ['-c', DOCUMENT_PROBE_SCRIPT, 'pdf-read', '{}', '/a.pdf'])],
    ['a changed program', probe({}, ['-c', `${DOCUMENT_PROBE_SCRIPT}\nimport os; os.remove(SRC)`, 'office-image', '{}', '/a.docx'])],
    ['another program', probe({ program: 'bash' })],
    ['a program path', probe({ program: '/usr/bin/python3' })],
    ['the sandbox turned off', probe({ sandboxEnabled: false })],
    ['a working folder', probe({ cwd: '/tmp' })],
    ['extra writable paths', probe({ extraWritablePaths: ['/'] })],
    ['a longer timeout', probe({ timeout: 300 })],
    ['options that are no JSON object', probe({}, ['-c', DOCUMENT_PROBE_SCRIPT, 'office-image', '[]', '/a.docx'])],
    ['options that are no JSON', probe({}, ['-c', DOCUMENT_PROBE_SCRIPT, 'office-image', '{parts', '/a.docx'])],
    ['a flag for a path', probe({}, ['-c', DOCUMENT_PROBE_SCRIPT, 'office-image', '{}', '-i'])],
    ['an extra argument', probe({}, ['-c', DOCUMENT_PROBE_SCRIPT, 'office-image', '{}', '/a.docx', '/b'])],
    ['no record', 'python3'],
  ])('refuses %s', (_label, args) => {
    expect(isDocumentProbeCommand(args, ['office-image'])).toBe(false);
  });
});
