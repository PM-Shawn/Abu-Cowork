/**
 * Real-Electron acceptance for the image-gen skill's transparency step: the
 * command SKILL.md gives the model (`python "<skill dir>/scripts/remove_chroma_key.py" …`)
 * runs through run_command with the bundled Python and does what the skill
 * says it does. A green-screen picture comes out as a PNG whose background is
 * transparent and whose subject is untouched; a file that already has the output's
 * name is not replaced (exit code 1); a picture that is not on a green or magenta
 * screen is refused and nothing is written (exit code 3).
 *
 * A loopback model scripts the turn; the pictures are written into the project
 * folder by this spec, and the result is read back from disk and decoded here.
 * The file names have a space and Chinese characters, as a user's files do.
 */
import { expect, test } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import type { ElectronApplication, Page } from 'playwright';
import {
  closeAbuElectron,
  configureLocalMockProvider,
  createElectronDataRoot,
  dismissFirstRunOverlays,
  launchAbuElectron,
  removeElectronDataRoot,
  type ElectronDataRoot,
} from './electronHelpers';
import {
  CHAT_PLACEHOLDER,
  READY_TIMEOUT,
  startOpenAiMock,
  taskRequests,
  waitForApp,
  type MockReplyPlan,
  type OpenAiMock,
} from './openAiMock';
import { persistedStoreVersion } from './storeVersions';

const PROJECT_NAME = 'E2E 透明底图';
const PROMPT = '请把绿幕图做成透明底';
const FINAL_TEXT = '透明底图处理完了。';
const REPLY_TIMEOUT = 120_000;

const SCRIPT = path.join(process.cwd(), 'builtin-skills', 'image-gen', 'scripts', 'remove_chroma_key.py');
const GREEN_SCREEN = '绿幕 图标.png';
const CUTOUT = '图标 透明.png';
/** In the folder before the turn, with bytes of its own: the second command names it as its output. */
const TAKEN = '已有 文件.png';
const NO_SCREEN = '白底 图标.png';
const NO_SCREEN_OUT = '白底 透明.png';

const WIDTH = 96;
const HEIGHT = 64;
/** The subject: a red block well inside the picture. */
const SUBJECT = { left: 32, top: 16, right: 64, bottom: 48 };
const RED: Rgb = [200, 30, 30];
const GREEN: Rgb = [0, 255, 0];
const WHITE: Rgb = [255, 255, 255];

type Rgb = readonly [number, number, number];
type Rgba = readonly [number, number, number, number];

let app: ElectronApplication | undefined;
let dataRoot: ElectronDataRoot | undefined;
let mock: OpenAiMock | undefined;

test.afterEach(async () => {
  if (app) await closeAbuElectron(app);
  app = undefined;
  if (mock) await mock.close();
  mock = undefined;
  if (dataRoot) removeElectronDataRoot(dataRoot);
  dataRoot = undefined;
});

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});

function crc32(bytes: Buffer): number {
  let c = 0xffffffff;
  for (const byte of bytes) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

/** An 8-bit RGB PNG: `background` everywhere, the red subject block in the middle. */
function pictureOn(background: Rgb): Buffer {
  const rows: Buffer[] = [];
  for (let y = 0; y < HEIGHT; y++) {
    const row = Buffer.alloc(1 + WIDTH * 3); // filter byte 0, then the pixels
    for (let x = 0; x < WIDTH; x++) {
      const inSubject = x >= SUBJECT.left && x < SUBJECT.right && y >= SUBJECT.top && y < SUBJECT.bottom;
      row.set(inSubject ? RED : background, 1 + x * 3);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(WIDTH, 0);
  header.writeUInt32BE(HEIGHT, 4);
  header.set([8, 2, 0, 0, 0], 8); // 8 bits, color type 2 (RGB)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** Decode an 8-bit RGBA PNG (color type 6, not interlaced) and return a pixel reader. */
function readRgbaPng(file: string): { width: number; height: number; at: (x: number, y: number) => Rgba } {
  const bytes = fs.readFileSync(file);
  expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  let width = 0;
  let height = 0;
  const data: Buffer[] = [];
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('latin1', offset + 4, offset + 8);
    const body = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      // 8 bits per channel, color type 6 (RGBA), not interlaced.
      expect([body[8], body[9], body[12]]).toEqual([8, 6, 0]);
    }
    if (type === 'IDAT') data.push(body);
    offset += 12 + length;
  }
  const raw = zlib.inflateSync(Buffer.concat(data));
  const stride = width * 4;
  const pixels = Buffer.alloc(height * stride);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let i = 0; i < stride; i++) {
      const value = raw[y * (stride + 1) + 1 + i];
      const left = i >= 4 ? pixels[y * stride + i - 4] : 0;
      const up = y > 0 ? pixels[(y - 1) * stride + i] : 0;
      const upLeft = y > 0 && i >= 4 ? pixels[(y - 1) * stride + i - 4] : 0;
      let predicted = 0;
      if (filter === 1) predicted = left;
      else if (filter === 2) predicted = up;
      else if (filter === 3) predicted = (left + up) >> 1;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const [dl, du, dul] = [Math.abs(p - left), Math.abs(p - up), Math.abs(p - upLeft)];
        predicted = dl <= du && dl <= dul ? left : du <= dul ? up : upLeft;
      } else expect(filter).toBe(0);
      pixels[y * stride + i] = (value + predicted) & 0xff;
    }
  }
  return {
    width,
    height,
    at: (x, y) => {
      const i = y * stride + x * 4;
      return [pixels[i], pixels[i + 1], pixels[i + 2], pixels[i + 3]];
    },
  };
}

/** The command SKILL.md gives the model, with the skill directory filled in. Double quotes read the same in zsh, bash and PowerShell. */
function removeKey(input: string, out: string): string {
  return `python "${SCRIPT}" --input "${input}" --out "${out}"`;
}

function commandCall(id: string, command: string): MockReplyPlan {
  return { kind: 'tool-call', toolCallId: id, toolName: 'run_command', arguments: { command, timeout: 180 } };
}

function messageText(message: { content?: unknown }): string {
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : ''))
    .join('\n');
}

/** The tool results the model has been sent so far, oldest first. */
function toolResults(body: unknown): string[] {
  const messages = (body as { messages?: Array<{ role?: string; content?: unknown }> } | null)?.messages ?? [];
  return messages.filter((message) => message.role === 'tool').map(messageText);
}

/** Launch the app with a project whose folder holds the three pictures, and a new task open in it. */
async function launchInProject(plans: MockReplyPlan[]): Promise<{ page: Page; workspace: string }> {
  const root = createElectronDataRoot();
  dataRoot = root;
  const workspace = path.join(root.rootDir, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(path.join(workspace, GREEN_SCREEN), pictureOn(GREEN));
  fs.writeFileSync(path.join(workspace, NO_SCREEN), pictureOn(WHITE));
  fs.writeFileSync(path.join(workspace, TAKEN), pictureOn(WHITE));
  const startedMock = await startOpenAiMock(plans);
  mock = startedMock;

  app = (await launchAbuElectron(root)).app;
  const page = await app.firstWindow({ timeout: READY_TIMEOUT });
  await waitForApp(page);
  await page.evaluate(({ name, workspacePath, version }) => {
    window.localStorage.setItem('abu-projects', JSON.stringify({
      state: {
        projects: {
          'project-cutout': {
            id: 'project-cutout', name, workspacePath, pinned: false, archived: false,
            createdAt: 1_800_000_000_000, updatedAt: 1_800_000_000_000, lastActiveAt: 1_800_000_000_000,
          },
        },
      },
      version,
    }));
  }, { name: PROJECT_NAME, workspacePath: workspace, version: persistedStoreVersion('abu-projects') });
  await dismissFirstRunOverlays(page);
  // The script writes a file; this spec is about the script, not about the approval of the command.
  await configureLocalMockProvider(page, startedMock.baseUrl, { supportsTools: true, permissionMode: 'autonomous' });

  await page.getByRole('button', { name: PROJECT_NAME, exact: true })
    .locator('xpath=..')
    .getByRole('button', { name: '新任务', exact: true })
    .click();
  await expect(page.getByPlaceholder(CHAT_PLACEHOLDER)).toBeVisible();
  return { page, workspace };
}

test('the skill\'s chroma-key command cuts a green screen to real transparency, leaves a file with the output name alone, and refuses a picture with no screen', async () => {
  test.setTimeout(240_000);
  const { page, workspace } = await launchInProject([
    commandCall('call-cut', removeKey(GREEN_SCREEN, CUTOUT)),
    commandCall('call-taken', removeKey(GREEN_SCREEN, TAKEN)),
    commandCall('call-no-screen', removeKey(NO_SCREEN, NO_SCREEN_OUT)),
    { kind: 'complete', responseText: FINAL_TEXT },
  ]);
  const cutout = path.join(workspace, CUTOUT);

  const composer = page.getByPlaceholder(CHAT_PLACEHOLDER);
  await composer.fill(PROMPT);
  await composer.press('Enter');
  await expect(page.getByText(FINAL_TEXT)).toBeVisible({ timeout: REPLY_TIMEOUT });

  const requests = taskRequests(mock!);
  expect(requests).toHaveLength(4);
  const [first, second, third] = toolResults(requests[3].body);

  // 1. The green screen is gone and the subject is as it was.
  expect(first).toContain('exit code: 0');
  expect(first).toContain(`Wrote ${CUTOUT}`);
  const picture = readRgbaPng(cutout);
  expect([picture.width, picture.height]).toEqual([WIDTH, HEIGHT]);
  for (const [x, y] of [[0, 0], [WIDTH - 1, 0], [0, HEIGHT - 1], [WIDTH - 1, HEIGHT - 1], [8, HEIGHT / 2]]) {
    expect(picture.at(x, y)[3], `background pixel ${x},${y} is transparent`).toBe(0);
  }
  const centre = picture.at((SUBJECT.left + SUBJECT.right) / 2, (SUBJECT.top + SUBJECT.bottom) / 2);
  expect(centre).toEqual([...RED, 255]);
  // The original stays next to the cutout, unchanged.
  expect(fs.readFileSync(path.join(workspace, GREEN_SCREEN)).equals(pictureOn(GREEN))).toBe(true);

  // 2. An output name that is taken: the file keeps the bytes it had before the turn (a cutout
  // would be an RGBA picture with a red block), the run fails, and the message names the file.
  expect(fs.readFileSync(path.join(workspace, TAKEN)).equals(pictureOn(WHITE))).toBe(true);
  expect(second).toContain('exit code: 1');
  expect(second).toContain(`${TAKEN} already exists`);

  // 3. A picture that is not on a green or magenta screen: exit code 3 and no output file.
  expect(third).toContain('exit code: 3');
  expect(third).toContain('nothing was written');
  expect(fs.existsSync(path.join(workspace, NO_SCREEN_OUT))).toBe(false);
});
