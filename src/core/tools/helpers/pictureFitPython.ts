import type { ReadFileContext } from '@/core/tools/fileOperationHost';
import type { FitStep } from '@/core/llm/imageFit';
import { base64ToUint8Array } from '@/utils/base64';
import { format, getI18n } from '@/i18n';
import { cleanProbeDetail, missingPythonDetail } from '../fileRead/documentProbe';
import { invokeTaskCommand } from './scopedCommand';
import type { CommandOutput } from './toolHelpers';
import { isWindows } from '@/utils/platform';

/**
 * The encoder of the one picture-fitting rule (`planImageFit`) for a read_file
 * call that has no native file access: the open-source Electron build, where no
 * authorization provider hands the tool a `files` object. It runs one step of
 * the plan on the bundled Python (Pillow), the same interpreter read_file's PDF
 * and picture views use, so macOS and Windows give the same pixels.
 *
 * The program holds no policy: it resizes to the given width, writes a JPEG or a
 * PNG, and says whether the result is within the given byte limit. It answers
 * `ok: false` for one thing only, bytes Pillow cannot open as a raster picture;
 * any other failure ends it with a traceback and a non-zero exit code. The caller
 * walks the steps. The fitted picture comes back as base64 on stdout, which a
 * command may fill to about 2 MB, so the limit passed in is also capped by what
 * fits there (`PYTHON_FIT_MAX_BYTES`): a step whose output is over that counts as
 * over the limit and the next, smaller step is tried.
 *
 * The program is passed with `python -c`; the path is its argv, never part of
 * its text. It holds no backtick and no `${` (it lives in a raw template literal).
 */
const FIT_SOURCE = String.raw`import sys, json, io, base64
from PIL import Image
path, width, fmt, quality, limit = sys.argv[1], int(sys.argv[2]), sys.argv[3], int(sys.argv[4]), int(sys.argv[5])


def emit(o):
    sys.stdout.write(json.dumps(o, separators=(',', ':')))
    sys.stdout.flush()


with open(path, 'rb') as f:
    data = f.read()
try:
    im = Image.open(io.BytesIO(data), formats=['PNG', 'JPEG', 'GIF', 'BMP', 'TIFF', 'WEBP'])
    source = im.format
    im.load()
except Exception as e:
    emit({'ok': False, 'error': type(e).__name__})
    sys.exit(0)
if width < im.width:
    im = im.resize((width, max(1, round(im.height * width / im.width))), Image.LANCZOS)
jpeg = fmt == 'jpeg' or (fmt == 'same' and source == 'JPEG')
if jpeg and (im.mode in ('RGBA', 'LA') or (im.mode == 'P' and 'transparency' in im.info)):
    im = im.convert('RGBA')
    flat = Image.new('RGB', im.size, 'white')
    flat.paste(im, mask=im.getchannel('A'))
    im = flat
if jpeg:
    im = im.convert('RGB')
elif im.mode not in ('RGB', 'RGBA', 'L', 'LA', 'P'):
    im = im.convert('RGBA')
out = io.BytesIO()
if jpeg:
    im.save(out, 'JPEG', quality=quality, optimize=True)
else:
    im.save(out, 'PNG', optimize=True)
raw = out.getvalue()
if len(raw) > limit:
    emit({'ok': True, 'over': len(raw)})
else:
    emit({'ok': True, 'data': base64.b64encode(raw).decode('ascii')})
`;

/** About 1.4 MB: its base64 form, with the JSON around it, stays under the ~2 MB a command may print. */
export const PYTHON_FIT_MAX_BYTES = 1_400_000;

export type PythonFitResult =
  | { status: 'ok'; bytes: Uint8Array }
  /** The picture came out over the byte limit. */
  | { status: 'over' }
  /** Pillow could not open the file's bytes as a picture: damaged or cut-off data, or no raster format. */
  | { status: 'failed' };

/** What the encoder printed, once it is known to be one of its three answers. */
type FitAnswer = { ok: false } | { ok: true; data: string } | { ok: true; over: number };

function isFitAnswer(value: unknown): value is FitAnswer {
  if (typeof value !== 'object' || value === null) return false;
  const answer = value as { ok?: unknown; data?: unknown; over?: unknown };
  if (answer.ok === false) return true;
  return answer.ok === true && (typeof answer.data === 'string' || typeof answer.over === 'number');
}

/** The error for an encoder that did not do its work: a fault of the installation or of this code, never of the picture. */
function encoderError(detail: string, cause?: unknown): Error {
  return new Error(format(getI18n().toolResult.fileRead.pictureEncoderFailed, { detail }), cause === undefined ? undefined : { cause });
}

/** The last lines of what a failed run printed, without the folders it names; its exit code when it printed nothing. */
function failureDetail(output: CommandOutput): string {
  const stderr = String(output.stderr ?? '').trim().split('\n').slice(-3).join('\n').slice(0, 500);
  return stderr ? cleanProbeDetail(stderr) : format(getI18n().toolResult.fileRead.programExitCode, { code: output.code });
}

/**
 * One step of the fit plan on a picture file.
 *
 * `failed` has one meaning: the program ran and Pillow could not open the file
 * as a picture. The caller then sends the file as it is and the send-time
 * check judges it. Everything else that goes wrong is an error and is thrown,
 * because it is a fault of the installation or of this code, not of the
 * picture: the command could not be started or was refused (the rejection of
 * `invokeTaskCommand`, an abort among them, `isTaskCommandAbortedError`, thrown as it
 * is, except that a missing interpreter is worded like every other encoder fault), the
 * program ended with a non-zero exit code (Python or Pillow missing, an
 * exception past the opening of the picture, a timeout), or it printed
 * something that is none of its answers.
 */
export async function fitPictureWithPython(
  path: string,
  step: FitStep,
  maxBytes: number,
  context?: ReadFileContext,
): Promise<PythonFitResult> {
  let output: CommandOutput;
  try {
    output = await invokeTaskCommand<CommandOutput>('run_argv_command', {
      program: isWindows() ? 'python' : 'python3',
      args: ['-c', FIT_SOURCE, path, String(step.width), step.format, String(step.quality), String(Math.min(maxBytes, PYTHON_FIT_MAX_BYTES))],
      timeout: 30,
    }, context, { commandIdPrefix: 'fit-image' });
  } catch (err) {
    // The host refuses to start an interpreter that is not on disk with a message that ends with the
    // install path (the user's name on Windows): the document reader's mapping, then the encoder's error.
    const missing = missingPythonDetail(err);
    if (missing) throw encoderError(missing, err);
    throw err;
  }
  const notes = getI18n().toolResult.fileRead;
  if (typeof output !== 'object' || output === null) throw encoderError(notes.programGaveNoAnswer);
  if (output.code !== 0) throw encoderError(failureDetail(output));
  let parsed: unknown;
  try {
    parsed = JSON.parse(String(output.stdout));
  } catch (err) {
    throw encoderError(notes.programAnswerNotJson, err);
  }
  if (!isFitAnswer(parsed)) throw encoderError(notes.programAnswerUnknown);
  if (!parsed.ok) return { status: 'failed' };
  return 'data' in parsed ? { status: 'ok', bytes: base64ToUint8Array(parsed.data) } : { status: 'over' };
}
