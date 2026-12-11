import { readTextFile, readFile as readBinFile, writeTextFile, readDir, exists, stat } from '../fsBridge';
import { invoke } from '@tauri-apps/api/core';
import type { ToolDefinition, ToolResultContent } from '../../../types';
import { isWindows } from '../../../utils/platform';
import { ensureParentDir, normalizeSeparators } from '../../../utils/pathUtils';
import { isSandboxEnabled, isNetworkIsolationEnabled } from '../../sandbox/config';
import { isCatastrophicDeleteTarget, isReadClosed } from '../pathSafety';
import {
  getFileExtension,
  IMAGE_EXTENSIONS,
  IMAGE_MEDIA_TYPES,
  resizeImageIfNeeded,
  uint8ArrayToBase64,
  OFFICE_EXTENSIONS,
  ARCHIVE_EXTENSIONS,
  extractOfficeText,
  listArchiveContents,
  similarityScore,
  type CommandOutput,
} from '../helpers/toolHelpers';
import { invokeTaskCommand, isTaskCommandAbortedError } from '../helpers/scopedCommand';
import { TOOL_NAMES } from '../toolNames';
import { getI18n, format } from '../../../i18n';
import { bindWorkspaceFromWrite } from '../../agent/defaultWorkspace';
import { captureTurnFileBefore, snapshotBeforeAiEdit } from '@/utils/aiEditSnapshots';
import { formatFileSize } from '@/utils/formatFileSize';
import { fuzzyFindAndReplace } from '../../skill/fuzzyPatch';
import { computeFileChange, MAX_COMPARABLE_TEXT_BYTES, type FileChange } from '@/core/files/fileChange';
import type { ToolFileAccess } from '@/core/tools/fileOperation';
import { Minimatch } from 'minimatch';
import { isToolResultError } from '@/core/agent/toolResultErrors';
import { recordFileVersion, recordedFileVersion } from '@/core/tools/fileReadRecords';
import { sha256Hex } from '@/core/session/turnUndoRecord';

/** The version `fileReadRecords` keeps for a file on disk: the SHA-256 of its bytes. */
async function fileVersionOf(path: string, files?: Pick<ToolFileAccess, 'readFile'>): Promise<string> {
  return sha256Hex(new Uint8Array(await (files ? files.readFile(path) : readBinFile(path))));
}

/** The version of a file just written with `text`: the tools write it as UTF-8, byte for byte. */
export function writtenVersionOf(text: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(text));
}

/** What a path held before a write, as far as the reported file change needs it. */
type TextBefore =
  | { state: 'absent' }
  | { state: 'text'; text: string }
  /** The path exists; it is no regular file or its text is over the comparable size. */
  | { state: 'unread' };

/** Reads the text a write is about to replace. */
async function readTextBefore(path: string, files?: ToolFileAccess): Promise<TextBefore> {
  const io = files ?? { exists, stat, readTextFile };
  if (!(await io.exists(path))) return { state: 'absent' };
  const info = await io.stat(path);
  if (!info.isFile || info.size > MAX_COMPARABLE_TEXT_BYTES) return { state: 'unread' };
  return { state: 'text', text: await io.readTextFile(path) };
}

function fileChangeAfterWrite(path: string, before: TextBefore | null, after: string | null): FileChange | null {
  if (before === null) return null;
  if (before.state === 'unread') {
    return { path: normalizeSeparators(path), kind: after === null ? 'delete' : 'modify' };
  }
  return computeFileChange({ path, before: before.state === 'text' ? before.text : null, after });
}

/**
 * Simple pessimistic file lock for concurrent agent safety.
 * Prevents two agents from writing the same file simultaneously.
 * Lock is held only during the write operation (not across turns).
 */
const fileLocks = new Map<string, string>(); // normalized path → loopId

export function acquireFileLock(path: string, loopId?: string): string | null {
  const normalized = path.replace(/\\/g, '/');
  const holder = fileLocks.get(normalized);
  if (holder && loopId && holder !== loopId) {
    return holder; // Return the holder's loopId (conflict)
  }
  if (loopId) fileLocks.set(normalized, loopId);
  return null; // Lock acquired
}

export function releaseFileLock(path: string): void {
  fileLocks.delete(path.replace(/\\/g, '/'));
}

/** Max file size (bytes) for full text reads without offset/limit. */
const MAX_TEXT_READ_SIZE = 256 * 1024; // 256 KB

/** Default number of lines to read when file exceeds size limit. */
const DEFAULT_LINE_LIMIT = 2000;

// Python source read by pdfplumber strategy. The file path is passed as
// argv[1] — never via string interpolation — so any characters in the path
// (quotes, $(...), backticks) cannot be parsed as Python or shell code.
const PDFPLUMBER_SCRIPT = `import sys, pdfplumber
pdf = pdfplumber.open(sys.argv[1])
print(chr(10).join((p.extract_text() or '') for p in pdf.pages))
pdf.close()`;

export const readFileTool: ToolDefinition = {
  name: TOOL_NAMES.READ_FILE,
  description: 'Read file contents. Supports text files, images (png/jpg/gif/webp — returns visual content), PDFs (text extraction), Office documents (.docx/.xlsx/.pptx — text extraction), and archives (.zip/.tar.gz — lists contents). Text files support offset (start line) and limit (line count) parameters for paginated reading.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path to the file to read' },
      offset: { type: 'number', description: 'Line number to start reading from (0-based). Only use when the file is too large to read at once.' },
      limit: { type: 'number', description: 'Number of lines to read. Only use when the file is too large to read at once.' },
    },
    required: ['path'],
  },
  execute: async (input, context) => {
    const io = context?.files ?? { readFile: readBinFile, readTextFile, stat, exists };
    const filePath = input.path as string;
    const ext = getFileExtension(filePath);
    const offset = typeof input.offset === 'number' ? Math.max(0, Math.floor(input.offset)) : undefined;
    const limit = typeof input.limit === 'number' ? Math.max(1, Math.floor(input.limit)) : undefined;
    // A read that showed the model any of the file records the whole file's
    // version, so write_file may overwrite it (fileReadRecords.ts). The
    // version is taken before the content is read and again after it.
    let versionBefore: string | undefined;
    const recordRead = async (): Promise<void> => {
      const versionAfter = await fileVersionOf(filePath, io);
      // The file changed while it was read, so no version names what the
      // model saw: nothing is recorded, and an overwrite needs another read.
      if (versionAfter !== versionBefore) return;
      await recordFileVersion(filePath, versionAfter, context);
    };
    // Extracted document text is recorded as a document; an error text is not.
    const documentText = async (text: string): Promise<string> => {
      if (!isToolResultError(text)) {
        context?.reportMetadata?.({ fileReadOutcome: { kind: 'document' } });
        await recordRead();
      }
      return text;
    };

    try {
      if (!(await io.exists(filePath))) {
        await recordFileVersion(filePath, null, context);
        return `Error reading file: File not found: ${filePath}`;
      }

      // --- Image files: return as vision content ---
      if (IMAGE_EXTENSIONS.has(ext)) {
        const mediaType = IMAGE_MEDIA_TYPES[ext] || 'image/png';
        // Non-vision models can't consume image content: a base64 block both
        // bloats context and gets rejected (400) by text-only providers (e.g.
        // GLM: "messages.content.type 取值范围 ['text']"). Skip the read and
        // return a text note so the model can inform the user gracefully.
        if (context?.supportsVision === false) {
          return format(getI18n().toolResult.file.imageSkipNoVision, { path: filePath, mediaType });
        }
        const bytes = new Uint8Array(await io.readFile(filePath));
        const needsNativeResize = Boolean(context?.files && bytes.length > 2 * 1024 * 1024);
        const resizedBytes = needsNativeResize
          ? await context!.files!.processImage(filePath, null, 'fit-width', { width: 1280 }) : null;
        if (needsNativeResize && !(resizedBytes instanceof Uint8Array)) throw new Error('Image processing returned no bytes');
        const { data, resized } = resizedBytes instanceof Uint8Array
          ? { data: uint8ArrayToBase64(resizedBytes), resized: true }
          : await resizeImageIfNeeded(bytes, 1280, context);
        const sizeKB = Math.round(bytes.length / 1024);
        const resizeNote = resized ? ' (auto-resized to 1280px width)' : '';
        await recordFileVersion(filePath, await sha256Hex(bytes), context);

        return [
          { type: 'text', text: `Image: ${filePath} (${sizeKB}KB, ${mediaType})${resizeNote}` },
          { type: 'image', source: { type: 'base64', media_type: resizedBytes ? 'image/png' : mediaType, data } },
        ] as ToolResultContent[];
      }

      versionBefore = await fileVersionOf(filePath, io);

      // --- PDF files: extract text ---
      if (ext === '.pdf') {
        if (context?.files) {
          const output = await context.files.runProcessor(filePath, isWindows() ? 'python' : 'python3',
            ['-c', PDFPLUMBER_SCRIPT, null]);
          return await documentText(output.code === 0 ? output.stdout : `Error reading PDF file: ${output.stderr}`);
        }
        // Strategy 1: pdftotext (macOS/Linux — fast, native)
        if (!isWindows()) {
          let extracted: string | undefined;
          try {
            const output = await invokeTaskCommand<CommandOutput>('run_argv_command', {
              program: 'pdftotext',
              args: [filePath, '-'],
              timeout: 30,
            }, context, { commandIdPrefix: 'read-pdf' });
            if (output.code === 0 && output.stdout.trim()) {
              extracted = output.stdout;
            }
          } catch (err) {
            if (isTaskCommandAbortedError(err)) return 'Error reading file: PDF extraction was aborted.';
            /* fall through to Python */
          }
          if (extracted !== undefined) return await documentText(extracted);
        }

        // Strategy 2: Python pdfplumber (cross-platform)
        let extracted: string | undefined;
        try {
          const pyBin = isWindows() ? 'python' : 'python3';
          const output = await invokeTaskCommand<CommandOutput>('run_argv_command', {
            program: pyBin,
            args: ['-c', PDFPLUMBER_SCRIPT, filePath],
            timeout: 30,
          }, context, { commandIdPrefix: 'read-pdf' });
          if (output.code === 0 && output.stdout.trim()) {
            extracted = output.stdout;
          }
        } catch (err) {
          if (isTaskCommandAbortedError(err)) return 'Error reading file: PDF extraction was aborted.';
          /* fall through to hint */
        }
        if (extracted !== undefined) return await documentText(extracted);

        // Strategy 3: User hint
        return isWindows()
          ? 'Error: Cannot read PDF as text. Please install Python and run: pip install pdfplumber'
          : 'Error: Cannot read PDF as text. Install pdftotext (brew install poppler) or: pip3 install pdfplumber';
      }

      // --- Office documents: extract text via Python ---
      if (OFFICE_EXTENSIONS.has(ext)) {
        return await documentText(await extractOfficeText(filePath, ext, context));
      }

      // --- Archives: list contents ---
      if (ARCHIVE_EXTENSIONS.has(ext) || filePath.endsWith('.tar.gz')) {
        const archiveExt = filePath.endsWith('.tar.gz') ? '.tar.gz' : ext;
        return await documentText(await listArchiveContents(filePath, archiveExt, context));
      }

      // --- Text files: read as UTF-8 with size gating and pagination ---
      const fileStat = await io.stat(filePath);
      const fileSize = fileStat.size;
      const hasRange = offset !== undefined || limit !== undefined;

      // File exceeds size limit and no range specified → reject with guidance
      if (fileSize > MAX_TEXT_READ_SIZE && !hasRange) {
        // Still read a small portion to count total lines via a fast heuristic
        const fullContent = await io.readTextFile(filePath);
        const totalLines = fullContent.split('\n').length;
        context?.reportMetadata?.({ fileReadOutcome: { kind: 'notice' } });
        return `File is too large to read at once (${formatFileSize(fileSize)}, ${totalLines} lines). ` +
          `Use offset and limit parameters to read specific portions, or use search_files to find relevant content.\n` +
          `Example: read_file(path, offset=0, limit=${DEFAULT_LINE_LIMIT}) to read the first ${DEFAULT_LINE_LIMIT} lines.`;
      }

      const content = await io.readTextFile(filePath);
      const allLines = content.split('\n');
      const totalLines = allLines.length;

      // Apply offset/limit if specified
      if (hasRange) {
        const startLine = offset ?? 0;
        const lineCount = limit ?? DEFAULT_LINE_LIMIT;
        const sliced = allLines.slice(startLine, startLine + lineCount);
        const numLines = sliced.length;
        const header = `[File: ${filePath} | ${formatFileSize(fileSize)} | Lines ${startLine}-${startLine + numLines - 1} of ${totalLines} total]`;
        context?.reportMetadata?.({
          fileReadOutcome: numLines === 0
            ? { kind: 'notice' }
            : { kind: 'text', startLine: startLine + 1, lineCount: numLines, totalLines, bodyStart: header.length + 1 },
        });
        if (numLines > 0) await recordRead();
        return `${header}\n${sliced.join('\n')}`;
      }

      context?.reportMetadata?.({
        fileReadOutcome: { kind: 'text', startLine: 1, lineCount: totalLines, totalLines, bodyStart: 0 },
      });
      await recordRead();
      return content;
    } catch (err) {
      return `Error reading file: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
  isConcurrencySafe: true,
};

/**
 * Ensure an HTML document declares UTF-8 so browsers/webviews don't fall back to a
 * locale-default encoding (e.g. GBK on Chinese systems) and mojibake CJK content.
 * writeTextFile always writes UTF-8 bytes; this makes the file self-declare it, which
 * also covers opening the file directly in an external browser (file://, where there
 * is no HTTP charset header to rely on).
 */
function ensureHtmlCharset(content: string): string {
  // Already declares an encoding (meta charset / http-equiv) or has a BOM — leave as-is.
  if (/<meta[^>]*charset/i.test(content) || content.startsWith('\uFEFF')) {
    return content;
  }
  const meta = '<meta charset="utf-8">';
  const headMatch = content.match(/<head[^>]*>/i);
  if (headMatch && headMatch.index !== undefined) {
    const idx = headMatch.index + headMatch[0].length;
    return content.slice(0, idx) + '\n    ' + meta + content.slice(idx);
  }
  const htmlMatch = content.match(/<html[^>]*>/i);
  if (htmlMatch && htmlMatch.index !== undefined) {
    const idx = htmlMatch.index + htmlMatch[0].length;
    return content.slice(0, idx) + `\n<head>${meta}</head>` + content.slice(idx);
  }
  // Fragment / no document structure — a BOM guarantees UTF-8 decoding.
  return '\uFEFF' + content;
}

export const writeFileTool: ToolDefinition = {
  name: TOOL_NAMES.WRITE_FILE,
  description: 'Write content to a file. Creates the file if it does not exist; overwrites if it does. Use only for creating new files — partial edits to existing files must use edit_file (full overwrite will lose sections not explicitly changed). Overwriting an existing file is refused until you have read its current content with read_file. Supports plain text only; cannot create binary files (.docx/.xlsx etc.).',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path to the file to write' },
      content: { type: 'string', description: 'Content to write to the file' },
    },
    required: ['path', 'content'],
  },
  execute: async (input, context) => {
    const path = input.path as string;
    const content = input.content as string;

    // Guard: reject binary formats with helpful error message
    const binaryExts = ['.docx', '.xlsx', '.pptx', '.zip', '.pdf', '.png', '.jpg', '.gif'];
    const ext = getFileExtension(path);
    if (binaryExts.includes(ext)) {
      return `Error: write_file only writes plain text. Cannot create ${ext} files directly. ` +
        `Use run_command to execute a script that generates the binary file programmatically.`;
    }

    // File lock: prevent concurrent writes from different agents
    const lockConflict = acquireFileLock(path, context?.loopId);
    if (lockConflict) {
      return format(getI18n().toolResult.file.errFileLocked, { path });
    }

    try {
      // Overwriting needs a read of the version on disk now: otherwise the
      // write would drop what the user or another agent changed meanwhile.
      if (await (context?.files ? context.files.exists(path) : exists(path))) {
        const recorded = await recordedFileVersion(path, context);
        if (recorded === undefined || recorded !== await fileVersionOf(path, context?.files)) {
          return format(getI18n().toolResult.file.errWriteNeedsRead, { path });
        }
      }
      await (context?.files ? context.files.ensureParentDir(path) : ensureParentDir(path));
      // Add UTF-8 BOM for CSV files so Excel opens them with correct encoding
      let finalContent = content;
      if (ext === '.csv' && !content.startsWith('\uFEFF')) {
        finalContent = '\uFEFF' + content;
      } else if (ext === '.html' || ext === '.htm') {
        finalContent = ensureHtmlCharset(content);
      }
      const before = context?.reportMetadata ? await readTextBefore(path, context.files) : null;
      // Pre-edit snapshot: capture the on-disk "before" state so this AI turn
      // shows up in the preview panel's version history. Fail-open — the
      // helper never throws and must not delay-fail the write.
      await snapshotBeforeAiEdit(path, {
        loopId: context?.loopId,
        conversationId: context?.conversationId,
        files: context?.files,
      });
      await (context?.files ? context.files.writeTextFile(path, finalContent) : writeTextFile(path, finalContent));
      await recordFileVersion(path, await writtenVersionOf(finalContent), context);
      const fileChange = fileChangeAfterWrite(path, before, finalContent);
      if (fileChange) context?.reportMetadata?.({ fileChange });
      // Lazily bind a managed default workspace only for a shell-confirmed
      // foreground turn. Background IM/schedule/trigger runs carry scoped,
      // per-run grants; persisting one here would silently widen that temporary
      // authority into a global read/write/execute workspace grant.
      if (context?.interactionMode === 'foreground') {
        // Fire-and-forget — workspace bookkeeping must never affect the write.
        void bindWorkspaceFromWrite(context.conversationId, path, context.interactionMode);
      }
      return `Successfully wrote ${content.length} characters to ${path}`;
    } catch (err) {
      return fileBusyMessage(err, path)
        ?? `Error writing file: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      releaseFileLock(path);
    }
  },
  isConcurrencySafe: false,
};

/**
 * Turns a Windows sharing violation into something the model can act on.
 *
 * Office and WPS hold a document open with a share mode that denies writes, so
 * editing a spreadsheet the user is looking at fails with EBUSY. Handed back
 * raw, that reads as a transient glitch and invites a retry loop against a lock
 * that will not clear on its own. It is not transient: someone has the file
 * open, and the only ways forward are for them to close it or for the edit to
 * happen inside the application instead.
 */
export function fileBusyMessage(error: unknown, path: string): string | null {
  // EBUSY only. A Windows sharing violation is what an open document produces;
  // EPERM and EACCES are a real permission problem — a protected directory, an
  // ACL — and telling the user to close an application they do not have open
  // would send them after the wrong thing.
  //
  // Matched on the message as well as the code: the errno survives the sidecar
  // transport, but the local plugin-fs path crosses Electron IPC, which
  // serializes only name/message/stack. Node's own text is `EBUSY: resource
  // busy or locked, ...`.
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (code !== 'EBUSY' && !/^EBUSY\b/.test(message)) return null;
  const t = getI18n().toolResult.file;
  // Naming the tool here, rather than only in a prompt section, is what
  // reaches a user who has Computer Use switched off: the channel-gate
  // section ships with it, this message ships with the failure.
  return format(t.errFileHeldByAnotherApp, { path })
    + (isWindows() ? t.errFileHeldCheckHint : '');
}

export const editFileTool: ToolDefinition = {
  name: TOOL_NAMES.EDIT_FILE,
  description: 'Edit a file via exact-match replacement. Use for partial file edits; safer than write_file. Read the file first (unless you created or edited it earlier in this session), then copy old_content from it verbatim: it must exactly match the text in the file, including whitespace and indentation.',
  descriptionByFamily: {
    gpt: 'Replace one block of text in an existing file. Read the file first, then copy old_content from it verbatim: the same lines, the same indentation, the same blank lines. Include enough surrounding lines for old_content to occur once in the file; a block that occurs twice is rejected. new_content is inserted in its place exactly as given. For a file that does not exist yet use write_file; for more than one change to a file make one call per change.',
  },
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path to the file to edit' },
      old_content: { type: 'string', description: 'The exact text to find and replace (must match exactly, including whitespace and indentation)' },
      new_content: { type: 'string', description: 'The new text to replace old_content with' },
    },
    required: ['path', 'old_content', 'new_content'],
  },
  execute: async (input, context) => {
    const path = input.path as string;
    const oldContent = input.old_content as string;
    const newContent = input.new_content as string;

    // File lock: prevent concurrent edits from different agents
    const lockConflict = acquireFileLock(path, context?.loopId);
    if (lockConflict) {
      return format(getI18n().toolResult.file.errFileLocked, { path });
    }

    try {
      // Check file exists
      if (!(await (context?.files ? context.files.exists(path) : exists(path)))) {
        return `Error: File not found: ${path}`;
      }

      const content = await (context?.files ? context.files.readTextFile(path) : readTextFile(path));

      // Count occurrences
      const occurrences = content.split(oldContent).length - 1;

      if (occurrences === 0) {
        // Exact match failed — try the tolerant strategies (line-trimmed,
        // whitespace-normalized) that already serve skill patching. They only
        // absorb whitespace drift (trailing spaces, tab↔space, per-line trim),
        // and fuzzyFindAndReplace refuses ambiguous (multi-location) matches,
        // so a fallback hit is safe to apply. Each avoided miss saves the model
        // a full re-read → retry round trip.
        const fuzzy = fuzzyFindAndReplace(content, oldContent, newContent);
        if (fuzzy.error === null && fuzzy.matchCount === 1 && fuzzy.strategy !== 'exact') {
          await snapshotBeforeAiEdit(path, {
            loopId: context?.loopId,
            conversationId: context?.conversationId,
            knownContent: content,
            files: context?.files,
          });
          await (context?.files ? context.files.writeTextFile(path, fuzzy.newContent) : writeTextFile(path, fuzzy.newContent));
          await recordFileVersion(path, await writtenVersionOf(fuzzy.newContent), context);
          context?.reportMetadata?.({
            fileChange: computeFileChange({ path, before: content, after: fuzzy.newContent }),
          });
          const oldLines = oldContent.split('\n').length;
          const newLines = newContent.split('\n').length;
          return `Successfully edited ${path}: replaced ${oldLines} line(s) with ${newLines} line(s) ` +
            `(matched with whitespace-tolerant fallback '${fuzzy.strategy}' — old_content differed from the file only in whitespace)`;
        }

        // Find most similar line to help the user
        const oldLines = oldContent.split('\n');
        const fileLines = content.split('\n');
        let bestMatch = '';
        let bestScore = 0;

        for (const fileLine of fileLines) {
          for (const oldLine of oldLines) {
            if (!oldLine.trim()) continue;
            const score = similarityScore(fileLine.trim(), oldLine.trim());
            if (score > bestScore) {
              bestScore = score;
              bestMatch = fileLine;
            }
          }
        }

        let hint = '';
        if (bestScore > 0.5) {
          hint = `\nMost similar line found:\n"${bestMatch.trim()}"`;
        }
        return `Error: old_content not found in file. Make sure it matches exactly, including whitespace and indentation.${hint}`;
      }

      if (occurrences > 1) {
        return `Error: old_content matches ${occurrences} locations. Please provide more surrounding context to make the match unique.`;
      }

      // Pre-edit snapshot (validation passed — we are definitely writing).
      // Reuses the already-read `content`, so no extra disk read.
      await snapshotBeforeAiEdit(path, {
        loopId: context?.loopId,
        conversationId: context?.conversationId,
        knownContent: content,
        files: context?.files,
      });

      // Perform replacement. Use a function replacer so new_content is inserted
      // verbatim — a string replacement would let JS interpret `$$`, `$&`,
      // `` $` ``, `$'` in new_content as special patterns (even with a string
      // search), silently corrupting any content containing a literal `$`.
      const updated = content.replace(oldContent, () => newContent);
      await (context?.files ? context.files.writeTextFile(path, updated) : writeTextFile(path, updated));
      await recordFileVersion(path, await writtenVersionOf(updated), context);
      context?.reportMetadata?.({
        fileChange: computeFileChange({ path, before: content, after: updated }),
      });

      const oldLines = oldContent.split('\n').length;
      const newLines = newContent.split('\n').length;
      return `Successfully edited ${path}: replaced ${oldLines} line(s) with ${newLines} line(s)`;
    } catch (err) {
      return fileBusyMessage(err, path)
        ?? `Error editing file: ${err instanceof Error ? err.message : String(err)}`;
    } finally {
      releaseFileLock(path);
    }
  },
  isConcurrencySafe: false,
};

export const deleteFileTool: ToolDefinition = {
  name: TOOL_NAMES.DELETE_FILE,
  description:
    'Move a file or directory to the operating-system Trash (recoverable) instead of ' +
    'deleting it permanently. ALWAYS prefer this over running `rm` through run_command: ' +
    '`rm` deletes permanently and cannot be undone, whereas delete_file lands the entry in ' +
    "the user's Trash. Before calling, tell the user exactly what you are about to delete " +
    'and get their confirmation.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path to the file or directory to move to Trash' },
    },
    required: ['path'],
  },
  execute: async (input, context) => {
    const path = input.path as string;
    // Hard block — enforced regardless of permission mode. checkWritePath alone only
    // returns needsPermission:true for the filesystem root / home dir, which resolves
    // to an automatic ALLOW in autonomous mode. Fail-closed: never call move_to_trash.
    if (await isCatastrophicDeleteTarget(path)) {
      return format(getI18n().toolResult.file.deleteRefusedCatastrophic, { path });
    }
    try {
      await context?.files?.prepareDelete(path);
      const before = context?.reportMetadata ? await readTextBefore(path, context.files) : null;
      await (context?.files ? captureTurnFileBefore(path, context?.loopId, context.files) : captureTurnFileBefore(path, context?.loopId));
      await (context?.files ? context.files.moveToTrash(path) : invoke('move_to_trash', { path }));
      const fileChange = fileChangeAfterWrite(path, before, null);
      if (fileChange) context?.reportMetadata?.({ fileChange });
      return format(getI18n().toolResult.file.movedToTrash, { path });
    } catch (err) {
      // Fail-closed: never fall back to a permanent delete.
      return format(getI18n().toolResult.file.trashFailed, {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  },
  isConcurrencySafe: false,
};

export const listDirectoryTool: ToolDefinition = {
  name: TOOL_NAMES.LIST_DIRECTORY,
  description: 'List directory contents. Returns file and subdirectory names with their types, sorted alphabetically.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path to the directory to list' },
    },
    required: ['path'],
  },
  execute: async (input, context) => {
    const dirPath = input.path as string;

    try {
      const entries = await (context?.files ? context.files.readDir(dirPath) : readDir(dirPath));
      if (entries.length === 0) {
        return `Directory "${dirPath}" is empty.`;
      }

      // Sort alphabetically (case-insensitive)
      entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));

      const lines = entries.map((entry) => {
        const type = entry.isDirectory ? '[DIR]' : '[FILE]';
        return `${type} ${entry.name}`;
      });
      return lines.join('\n');
    } catch (err) {
      return `Error listing directory: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
  isConcurrencySafe: true,
};

/**
 * Drop the lines of a recursive search's output that name a file the hard
 * blocks close to reads (see `isReadClosed`). `pathOf` pulls the file path out
 * of one line; a line it cannot read a path from is kept.
 */
async function dropClosedPaths(lines: string[], pathOf: (line: string) => string | null): Promise<string[]> {
  const closed = new Map<string, boolean>();
  const kept: string[] = [];
  for (const line of lines) {
    const path = pathOf(line);
    if (path !== null) {
      let isClosed = closed.get(path);
      if (isClosed === undefined) {
        isClosed = await isReadClosed(path);
        closed.set(path, isClosed);
      }
      if (isClosed) continue;
    }
    kept.push(line);
  }
  return kept;
}

/**
 * Run a recursive shell search a page at a time until `maxResults` lines are
 * left after the closed files are dropped (`dropClosedPaths`), or the output
 * ends. The shell cuts its output to a page before the result comes back, and
 * the closed files can only be told here: with a single page, a page that came
 * wholly from closed files would read as "no matches", and a page that lost
 * some lines as "nothing more". `commandFor(skip, take)` builds the command
 * that prints `take` lines after the first `skip`; the page doubles each round.
 *
 * Returns the kept lines (possibly more than `maxResults`), the last command's
 * output, whose exit code and stderr describe a search that printed nothing,
 * and how the search ended (`commandHost.cjs`):
 * - `finished`: it ran to the end of the output, or kept enough lines;
 * - `stopped`: a page hit the host's time limit (exit code -1 and the time
 *   limit line on stderr) or its output cap (the `[truncated: output too
 *   large]` line the host appends, which is not a match). What it printed is
 *   not the end of the output; `reason` is the host's line about it;
 * - `failed`: a page could not run (exit code -1 for any other reason: the
 *   working folder, the spawn, a signal); `output.stderr` says why.
 */
async function searchShellByPages(
  commandFor: (skip: number, take: number) => string,
  commandIdPrefix: string,
  context: Parameters<ToolDefinition['execute']>[1],
  pathOf: (line: string) => string | null,
  maxResults: number,
): Promise<{ lines: string[]; output: CommandOutput; end: 'finished' | 'stopped' | 'failed'; reason?: string }> {
  const lines: string[] = [];
  let skip = 0;
  let take = maxResults;
  for (;;) {
    const output = await invokeTaskCommand<CommandOutput>('run_shell_command', {
      command: commandFor(skip, take),
      cwd: null,
      background: false,
      timeout: 15,
      sandboxEnabled: isSandboxEnabled(),
      networkIsolation: isNetworkIsolationEnabled(),
      extraWritablePaths: [],
    }, context, { commandIdPrefix });
    let text = output.stdout.replace(/\r\n/g, '\n').trim();
    const capped = text.endsWith(OUTPUT_CAP_LINE);
    if (capped) text = text.slice(0, -OUTPUT_CAP_LINE.length).trim();
    const page = text ? text.split('\n') : [];
    lines.push(...await dropClosedPaths(page, pathOf));
    if (capped) return { lines, output, end: 'stopped', reason: OUTPUT_CAP_LINE };
    if (output.code === -1) {
      const timedOut = TIME_LIMIT_LINE.exec(output.stderr);
      return timedOut ? { lines, output, end: 'stopped', reason: timedOut[0] } : { lines, output, end: 'failed' };
    }
    // A page shorter than asked for is the end of the output.
    if (lines.length >= maxResults || page.length < take) return { lines, output, end: 'finished' };
    skip += page.length;
    take *= 2;
  }
}

/** The lines `commandHost.cjs` adds when it cuts a command's output at its cap or stops it at the time limit. */
const OUTPUT_CAP_LINE = '[truncated: output too large]';
const TIME_LIMIT_LINE = /\[Command timed out after \d+s and was killed\]/;

/** What a search stopped at the time limit or the output cap adds to its result: that more may exist, and the host's line. */
function searchStoppedNote(reason: string | undefined): string {
  return `${getI18n().toolResult.file.searchStopped}${reason ? `\n${reason}` : ''}`;
}

/** `path:12:text` (grep -n, or the Windows command's explicit format); the path may hold a drive colon. */
function grepLinePath(line: string): string | null {
  const match = /^(.*?):\d+:/.exec(line);
  return match ? match[1] : null;
}

export const searchFilesTool: ToolDefinition = {
  name: TOOL_NAMES.SEARCH_FILES,
  description: 'Search file contents in a directory (similar to grep). Use this to search file contents; use find_files to search by file name. Returns matching lines with their file paths and line numbers.',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'The text or regex pattern to search for' },
      path: { type: 'string', description: 'Directory to search in (absolute path)' },
      include: { type: 'string', description: 'File glob pattern to include (e.g., "*.ts", "*.py")' },
      max_results: { type: 'number', description: 'Maximum number of matching lines to return (default 50)' },
    },
    required: ['pattern', 'path'],
  },
  execute: async (input, context) => {
    const pattern = input.pattern as string;
    const searchPath = input.path as string;
    const include = input.include as string | undefined;
    const safeMaxResults = Math.min(Math.max(1, Math.floor(Number(input.max_results) || 50)), 500);

    if (context?.files) {
      try {
        if (!pattern || pattern.length > 4096 || (include?.length ?? 0) > 4096) {
          return 'Error: Search pattern is empty or exceeds the supported limit.';
        }
        const includeMatcher = include ? new Minimatch(include, { dot: true, platform: 'linux' }) : undefined;
        const entries = context.files.walkFiles(searchPath);
        const lines: string[] = [];
        for await (const entry of entries) {
          if (includeMatcher && !includeMatcher.match(entry.name)) continue;
          if (await isReadClosed(entry.path)) continue;
          const result = await context.files.searchLines(entry.path, pattern, safeMaxResults - lines.length);
          for (const match of result.matches) lines.push(`${entry.path}:${match.lineNumber}:${match.line}`);
          if (lines.length >= safeMaxResults) break;
        }
        return lines.length
          ? `Found ${lines.length}${lines.length >= safeMaxResults ? '+' : ''} matches:\n${lines.join('\n')}`
          : 'No matches found.';
      } catch (err) {
        return `Error searching files: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    // Sanitize inputs to prevent injection (strip newlines then escape quotes)
    const safePattern = pattern.replace(/[\n\r]/g, ' ').replace(/'/g, "'\\''");
    const safePath = searchPath.replace(/[\n\r]/g, ' ').replace(/'/g, "'\\''");

    let commandFor: (skip: number, take: number) => string;
    if (isWindows()) {
      // Windows: use PowerShell for recursive grep-like search
      const psPattern = pattern.replace(/[\n\r]/g, ' ').replace(/'/g, "''");
      const psPath = searchPath.replace(/[\n\r]/g, ' ').replace(/'/g, "''");
      const includeFilter = include
        ? ` -Include '${include.replace(/'/g, "''")}'`
        : '';
      // Select-String's default text prints a path relative to the shell's
      // current directory when the file lies under it. Build each line from the
      // match object's own full Path so every hit names an absolute file.
      commandFor = (skip, take) => `Get-ChildItem -Path '${psPath}' -Recurse -File${includeFilter} | Select-String -Pattern '${psPattern}' | Select-Object${skip > 0 ? ` -Skip ${skip}` : ''} -First ${take} | ForEach-Object { '{0}:{1}:{2}' -f $_.Path, $_.LineNumber, $_.Line }`;
    } else {
      let grep = `grep -rn --color=never '${safePattern}' '${safePath}'`;
      if (include) {
        const safeInclude = include.replace(/[\n\r]/g, ' ').replace(/'/g, "'\\''");
        grep = `grep -rn --color=never --include='${safeInclude}' '${safePattern}' '${safePath}'`;
      }
      commandFor = (skip, take) => `${grep}${skip > 0 ? ` | tail -n +${skip + 1}` : ''} | head -n ${take}`;
    }

    try {
      // The shell walks every file under the folder; what the hard blocks
      // close to reads is dropped from what comes back.
      const { lines, output, end, reason } = await searchShellByPages(commandFor, 'search-files', context, grepLinePath, safeMaxResults);
      // A page that could not run is the host's error, whatever earlier pages found.
      if (end === 'failed') return `Error: ${output.stderr.trim()}`;
      if (lines.length > 0) {
        const shown = lines.slice(0, safeMaxResults);
        const more = lines.length >= safeMaxResults || end === 'stopped' ? '+' : '';
        return `Found ${shown.length}${more} matches:\n${shown.join('\n')}${end === 'stopped' ? `\n\n${searchStoppedNote(reason)}` : ''}`;
      }
      if (end === 'stopped') return `Error: ${searchStoppedNote(reason)}`;
      if (output.stdout.trim()) {
        return 'No matches found.';
      }
      if (output.code === 1) {
        return 'No matches found.';
      }
      if (output.stderr.trim()) {
        return `Error: ${output.stderr.trim()}`;
      }
      return 'No matches found.';
    } catch (err) {
      return `Error searching files: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
  isConcurrencySafe: true,
};

export const findFilesTool: ToolDefinition = {
  name: TOOL_NAMES.FIND_FILES,
  description: 'Find files by name pattern (similar to the find command). Use this to search by file name; use search_files to search file contents. Returns a list of matching file paths.',
  inputSchema: {
    type: 'object',
    properties: {
      pattern: { type: 'string', description: 'File name pattern to search for (glob, e.g., "*.ts", "*.py", "README*")' },
      path: { type: 'string', description: 'Directory to search in (absolute path)' },
      max_results: { type: 'number', description: 'Maximum number of results to return (default 100)' },
    },
    required: ['pattern', 'path'],
  },
  execute: async (input, context) => {
    const pattern = input.pattern as string;
    const searchPath = input.path as string;
    const safeMaxResults = Math.min(Math.max(1, Math.floor(Number(input.max_results) || 100)), 500);

    if (context?.files) {
      try {
        if (!pattern || pattern.length > 4096) return 'Error: File pattern is empty or exceeds the supported limit.';
        const matcher = new Minimatch(pattern, { dot: true, platform: 'linux' });
        const entries = context.files.walkFiles(searchPath, { excludeNames: ['.git', 'node_modules'] });
        const paths: string[] = [];
        for await (const entry of entries) {
          if (!matcher.match(entry.name)) continue;
          if (await isReadClosed(entry.path)) continue;
          paths.push(entry.path);
          if (paths.length >= safeMaxResults) break;
        }
        return paths.length
          ? `Found ${paths.length}${paths.length >= safeMaxResults ? '+' : ''} files:\n${paths.join('\n')}`
          : 'No files found matching the pattern.';
      } catch (err) {
        return `Error finding files: ${err instanceof Error ? err.message : String(err)}`;
      }
    }

    // Sanitize inputs (strip newlines then escape quotes)
    const safePattern = pattern.replace(/[\n\r]/g, ' ').replace(/'/g, "'\\''");
    const safePath = searchPath.replace(/[\n\r]/g, ' ').replace(/'/g, "'\\''");

    let commandFor: (skip: number, take: number) => string;
    if (isWindows()) {
      // Windows: use PowerShell for recursive file find
      const psPattern = pattern.replace(/[\n\r]/g, ' ').replace(/'/g, "''");
      const psPath = searchPath.replace(/[\n\r]/g, ' ').replace(/'/g, "''");
      commandFor = (skip, take) => `Get-ChildItem -Path '${psPath}' -Recurse -Name -Include '${psPattern}' | Where-Object { $_ -notlike '*\\node_modules\\*' -and $_ -notlike '*\\.git\\*' } | Select-Object${skip > 0 ? ` -Skip ${skip}` : ''} -First ${take}`;
    } else {
      commandFor = (skip, take) => `find '${safePath}' -name '${safePattern}' -not -path '*/node_modules/*' -not -path '*/.git/*' 2>/dev/null${skip > 0 ? ` | tail -n +${skip + 1}` : ''} | head -n ${take}`;
    }

    try {
      const { lines, output, end, reason } = await searchShellByPages(commandFor, 'find-files', context, (line) => {
        // Windows lists names relative to the folder searched.
        const name = line.trim();
        if (!name) return null;
        return /^([a-zA-Z]:)?[\\/]/.test(name) ? name : `${searchPath.replace(/[\\/]+$/, '')}/${name}`;
      }, safeMaxResults);
      if (end === 'failed') return `Error: ${output.stderr.trim()}`;
      if (lines.length > 0) {
        const shown = lines.slice(0, safeMaxResults);
        const more = lines.length >= safeMaxResults || end === 'stopped' ? '+' : '';
        return `Found ${shown.length}${more} files:\n${shown.join('\n')}${end === 'stopped' ? `\n\n${searchStoppedNote(reason)}` : ''}`;
      }
      if (end === 'stopped') return `Error: ${searchStoppedNote(reason)}`;
      return 'No files found matching the pattern.';
    } catch (err) {
      return `Error finding files: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
  isConcurrencySafe: true,
};

/** What the Host reports about one document a running Office/WPS has open. */
interface OpenDocumentMatch {
  app: string;
  name: string;
  path: string;
  unsaved: boolean;
  samePath: boolean;
}

interface OpenDocumentReport {
  supported: boolean;
  complete: boolean;
  documents: OpenDocumentMatch[];
}

/**
 * Is the user sitting in this document right now?
 *
 * The write itself already fails when they are — Office holds a share-mode
 * lock — but finding out that way is too late to be useful: the failure lands
 * mid-task, says nothing about which application or whether their edits are
 * saved, and the only honest thing left to say is "something went wrong".
 *
 * Asking first turns that into a question the user can answer. The unsaved
 * flag is the part no other channel can supply, and it is the part that
 * decides the answer: "close it and I'll edit the file" is fine when their
 * work is on disk and destroys it when it is not.
 */
export const checkOpenDocumentTool: ToolDefinition = {
  name: TOOL_NAMES.CHECK_OPEN_DOCUMENT,
  description: 'Windows only. Ask whether one file is currently open in Excel, Word, PowerPoint or WPS, and whether it has unsaved edits. Use it before rewriting a document the user may be working in, and whenever writing one fails with a permission or sharing error. It reads nothing else about the file and never opens an application.',
  inputSchema: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute path of the document to ask about' },
    },
    required: ['path'],
  },
  execute: async (input, context) => {
    const path = input.path as string;
    const t = getI18n().toolResult.file;
    let report: OpenDocumentReport;
    try {
      report = context?.files ? await context.files.openDocument(path)
        : await invoke<OpenDocumentReport>('office_open_documents', { path });
    } catch (err) {
      // An unreachable helper is "could not tell", not "not open" — the two
      // lead the user to opposite places.
      return format(t.docCheckUnknown, { path }) + `\n(${err instanceof Error ? err.message : String(err)})`;
    }

    if (!report.supported) return t.docCheckUnsupported;

    // The Host reports a stable token (`wps-spreadsheets`); what the user
    // reads is their own name for it. An unknown token falls through as
    // itself rather than becoming a blank in the sentence.
    const displayName = (token: string): string => t.docCheckApps[token] ?? token;

    const open = report.documents.find((document) => document.samePath);
    if (open) {
      return format(open.unsaved ? t.docCheckOpenUnsaved : t.docCheckOpenSaved, {
        name: open.name,
        app: displayName(open.app),
      });
    }

    // Nothing at this path. A same-named document open from somewhere else is
    // worth one line: without it the model has no way to explain why a window
    // titled with this file name is on screen and the write still succeeded.
    const elsewhere = report.documents[0];
    if (elsewhere) {
      const namesake = format(t.docCheckSameNameElsewhere, {
        name: elsewhere.name,
        app: displayName(elsewhere.app),
        otherPath: elsewhere.path,
      });
      return report.complete ? namesake : `${format(t.docCheckUnknown, { path })}\n${namesake}`;
    }

    return report.complete ? format(t.docCheckNotOpen, { path }) : format(t.docCheckUnknown, { path });
  },
  isConcurrencySafe: true,
};
