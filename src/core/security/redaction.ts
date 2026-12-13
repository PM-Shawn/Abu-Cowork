const DATA_URL_PREFIX_PATTERN = /data:/gi;
const BASE64_PAYLOAD_CHARACTER = /^[a-zA-Z0-9+/_=-]$/;
/** Characters that end a path: whitespace, quotes, angle brackets, and Chinese/Japanese full-width punctuation. */
const PATH_STOP = /[\s"'`<>，。；：！？、）】」』》]/u;
/** A word that begins a URL: never the rest of a path before it. */
const URL_WORD = /^[a-zA-Z][a-zA-Z0-9+.-]+:\/\//;
/**
 * Characters at the end of a path that may belong to the sentence or the markup
 * around it instead: punctuation, Markdown emphasis, and closing brackets (kept
 * only when the path opened them).
 */
const TRAILING_CHARACTER = /[.,;:!?*)\]]/;
/**
 * A user's folder, wherever a path reaches it (`/System/Volumes/Data/Users/x`,
 * `/c/Users/x`, `../Users/x`), in any case: the default file systems of macOS
 * and Windows ignore case, so `/USERS/alice` is `/Users/alice`.
 */
const USER_FOLDER = /^(?:users|home)$/i;
/**
 * The path of a file:// URL, which is always a path on this machine; the
 * scheme stays. Found wherever the scheme is, also glued to a word
 * (`9file:///a`) or inside another URL (`https://h/?u=file:///a`).
 */
const FILE_URL_PATH_START = /(?<=file:\/\/)[^\s"'`<>]/giu;
/** A drive letter, also right after Chinese text (`已保存到C:\…`), not inside a word (`ABC:/`). */
const WINDOWS_PATH_START = /(?<![A-Za-z0-9_])[A-Za-z]:[\\/]/g;
/** `\\server\share`, also written `\\server/share`; a lone escaped backslash in JSON text (`\\n`) is no share. */
const UNC_PATH_START = /\\\\[\p{L}\p{N}_.$?-]+[\\/]/gu;
const ANGLE_PATH = /<((?:[\\/]|~[\\/]|[A-Za-z]:[\\/])[^<>\r\n]*)>/g;

function redactBase64DataUrls(value: string): string {
  let cursor = 0;
  let searchFrom = 0;
  let output = '';

  while (searchFrom < value.length) {
    DATA_URL_PREFIX_PATTERN.lastIndex = searchFrom;
    const match = DATA_URL_PREFIX_PATTERN.exec(value);
    if (!match) break;

    const start = match.index;
    let index = DATA_URL_PREFIX_PATTERN.lastIndex;
    let quote: '"' | "'" | null = null;
    let comma = -1;
    while (index < value.length) {
      const character = value[index];
      if (quote) {
        if (character === '\\') {
          index += 2;
          continue;
        }
        if (character === quote) quote = null;
      } else if (character === '"' || character === "'") {
        quote = character;
      } else if (character === ',') {
        comma = index;
        break;
      } else if (character === '\r' || character === '\n' || character === '<' || character === '>') {
        break;
      }
      index++;
    }

    if (comma < 0 || !/;\s*base64\s*$/i.test(value.slice(DATA_URL_PREFIX_PATTERN.lastIndex, comma))) {
      searchFrom = DATA_URL_PREFIX_PATTERN.lastIndex;
      continue;
    }

    let end = comma + 1;
    while (end < value.length) {
      const character = value[end];
      if (BASE64_PAYLOAD_CHARACTER.test(character)) {
        end++;
        continue;
      }
      if (character === '\r' || character === '\n') {
        let next = end;
        while (value[next] === '\r' || value[next] === '\n') next++;
        if (next < value.length && BASE64_PAYLOAD_CHARACTER.test(value[next])) {
          end = next;
          continue;
        }
      }
      break;
    }

    output += value.slice(cursor, start);
    output += '[REDACTED:base64]';
    cursor = end;
    searchFrom = end;
  }

  return output + value.slice(cursor);
}

/** Redact inline media payloads without removing ordinary filesystem paths. */
export function redactInlineMediaPayloads(value: string): string {
  return redactBase64DataUrls(value);
}

/** What can stand right before a lone `/name` without it being a divisor (`(¥3)/year`, `12%/year`). */
const DIVISOR_BEFORE = /[)\]）】%]/;
/** A file name with an extension (`/a.png`), or a plain ASCII name (`/tmp`, `/etc`). */
const FILE_NAME = /\.[A-Za-z0-9]{1,8}$/;
const ASCII_NAME = /^[A-Za-z_][A-Za-z0-9_-]*$/;
/**
 * What stands right before a `/` that sits inside running text: a letter or
 * digit outside ASCII (`客户资料/合同.pdf`), a dot or a hyphen (`e.g./i.e.`,
 * `pre-/post-processing`).
 */
const TEXT_BEFORE_SLASH = /^(?:(?!\p{ASCII})[\p{L}\p{N}]|[.-])$/u;

function isSeparator(character: string | undefined): boolean {
  return character === '/' || character === '\\';
}

/** Whether `text[from, to)` is a user's folder name (`Users`, `home`, in any case). */
function isUserFolder(text: string, from: number, to: number): boolean {
  return (to - from === 4 || to - from === 5) && USER_FOLDER.test(text.slice(from, to));
}

/**
 * The words after a space that may still belong to a path: one space apart, on
 * the same line, and at most four, the most words a folder or file name may hold
 * after the space that ends its first word. Read from the space (sticky).
 */
const FOLLOWING_WORDS = /(?: [^\s"'`<>，。；：！？、）】」』》]+){1,4}/uy;
/** A word that begins a new path, so it is not the rest of this one. */
const PATH_WORD_START = /^(?:[A-Za-z]:[\\/]|\\\\|[\\/]|~[\\/]|\.\.?[\\/])/;
/** `and/or`, `TCP/IP`: a slash between two plain words. */
const SLASHED_WORDS = /^[A-Za-z]+\/[A-Za-z]+$/;
const FILE_NAME_WORD = /^[^\s\\/]+\.[A-Za-z0-9]{1,5}$/;
/** A word that ends a sentence, so the words after it are not part of a name. */
const SENTENCE_END = /[.,;:!?*]$/;

/**
 * Whether the words after the space at `at`, taken as the rest of a name under a
 * user's folder, reach the end of the path: a word with a separator inside it
 * (`Folder\contract.pdf`) that is not a URL or, when the segment so far has no
 * extension (`segmentHasDot`), a file name (`b.docx`), within the next four
 * words and before any word that ends a sentence or starts a path or a URL.
 * Prose after the path (`and then closed the file.`) reaches neither.
 */
function nameContinues(text: string, at: number, segmentHasDot: boolean): boolean {
  if (SENTENCE_END.test(text[at - 1])) return false;
  FOLLOWING_WORDS.lastIndex = at;
  const words = (FOLLOWING_WORDS.exec(text)?.[0] ?? '').slice(1).split(' ');
  for (const word of words) {
    const startsAnother = PATH_WORD_START.test(word) || URL_WORD.test(word);
    // After a file name (`a.pdf and/or …`) a slash between two plain words is prose.
    const prose = segmentHasDot && SLASHED_WORDS.test(word);
    const separated = /[\\/]/.test(word) && !startsAnother && !prose;
    if (separated || (!segmentHasDot && FILE_NAME_WORD.test(word))) return true;
    if (startsAnother || SENTENCE_END.test(word)) return false;
  }
  return false;
}

/**
 * One stretch of text that a path was read over, indexed once: where its
 * separators are (a run of `/` and `\` is one separator, so `a//b` has the
 * segments `a` and `b`), which segments are a user's folder, and how its
 * brackets balance. Every path start inside the stretch is judged from this
 * index, so a text where many starts fall inside one stretch that no rule
 * redacts (`客/客/客/…`) is still read once.
 */
class PathStretch {
  readonly text: string;
  readonly from: number;
  /** Where the path read from `from` stopped. */
  readonly to: number;
  /** Whether that path went on past a space. */
  readonly continued: boolean;
  private readonly runStarts: number[] = [];
  private readonly runEnds: number[] = [];
  /** For run `k`, the first run at or after `k` whose segment before it (after run `k - 1`) is a user's folder. */
  private readonly nextUserFolder: number[];
  /** `(` minus `)`, and `[` minus `]`, in `text[from, from + i)`. */
  private readonly parens: Int32Array;
  private readonly squares: Int32Array;
  /** Where the run of `TRAILING_CHARACTER` that ends at `to` begins, and its `)` and `]`, last first. */
  private readonly trailingFrom: number;
  private readonly trailingParens: number[] = [];
  private readonly trailingSquares: number[] = [];

  constructor(text: string, from: number, to: number, continued = false) {
    this.text = text;
    this.from = from;
    this.to = to;
    this.continued = continued;
    this.parens = new Int32Array(to - from + 1);
    this.squares = new Int32Array(to - from + 1);
    const userFolder: boolean[] = [];
    let parens = 0;
    let squares = 0;
    for (let i = from; i < to; i++) {
      const character = text[i];
      if (isSeparator(character)) {
        if (i > from && isSeparator(text[i - 1])) {
          this.runEnds[this.runEnds.length - 1] = i + 1;
        } else {
          const runs = this.runStarts.length;
          userFolder.push(runs > 0 && isUserFolder(text, this.runEnds[runs - 1], i));
          this.runStarts.push(i);
          this.runEnds.push(i + 1);
        }
      } else if (character === '(') parens++;
      else if (character === ')') parens--;
      else if (character === '[') squares++;
      else if (character === ']') squares--;
      this.parens[i - from + 1] = parens;
      this.squares[i - from + 1] = squares;
    }
    this.nextUserFolder = new Array<number>(userFolder.length + 1);
    this.nextUserFolder[userFolder.length] = userFolder.length;
    for (let k = userFolder.length - 1; k >= 0; k--) this.nextUserFolder[k] = userFolder[k] ? k : this.nextUserFolder[k + 1];
    let trailingFrom = to;
    while (trailingFrom > from && TRAILING_CHARACTER.test(text[trailingFrom - 1])) {
      trailingFrom--;
      if (text[trailingFrom] === ')') this.trailingParens.push(trailingFrom);
      else if (text[trailingFrom] === ']') this.trailingSquares.push(trailingFrom);
    }
    this.trailingFrom = trailingFrom;
  }

  /**
   * Where the path that starts at `start` ends: at `to`, less the trailing
   * sentence punctuation, Markdown emphasis and unmatched closing brackets,
   * which are left to the text around the path. Walking back from `to`, the
   * path stops at the first character that is not one of those, at the first
   * `)` after the unmatched ones are gone, or at the first `]` likewise.
   */
  end(start: number): number {
    const parens = this.parens[this.to - this.from] - this.parens[start - this.from];
    const squares = this.squares[this.to - this.from] - this.squares[start - this.from];
    const kept = Math.max(
      this.trailingFrom - 1,
      start - 1,
      this.trailingParens[Math.max(0, -parens)] ?? -1,
      this.trailingSquares[Math.max(0, -squares)] ?? -1,
    );
    return kept + 1;
  }

  /**
   * Whether the path `text[start, end)` names a place on this machine, told by
   * its shape and never by which folder it starts in (any root, any case, any
   * language): `~/x`; a path through a user's folder (`Users/<name>`,
   * `home/<name>`, in any case), whatever it starts with or follows; and, for
   * a path that starts with `/` that does not follow a letter or digit outside
   * ASCII, a dot or a hyphen (`before`), one of two or more segments (`/a/b`)
   * or a lone `/name` that is a file name (an extension of 1-8 ASCII letters or
   * digits) or a plain ASCII name (`/tmp`: starts with a letter or `_`, then
   * letters, digits, `_`, `-`) and does not follow a closing bracket or percent
   * sign (inside `<…>` a lone name is a closing tag, as in `</div>`, so
   * `loneNameCounts` is false there). A lone `/年` or `/个` is a divisor in
   * prose, and `客户资料/合同.pdf` is text, not a path.
   */
  isLocal(start: number, end: number, before: string, loneNameCounts: boolean): boolean {
    const text = this.text;
    // The runs inside the path: `first` to `last`. No run is cut by `end`.
    const first = this.firstRunEndingAfter(start);
    const last = this.firstRunEndingAfter(end) - 1;
    if (first > last) {
      // One segment, the whole path.
      return false;
    }
    const firstSegmentEnd = Math.max(this.runStarts[first], start);
    const lastSegmentFull = end > this.runEnds[last];
    const inner = last - first; // segments between two runs, never empty
    const firstSegmentIsTilde = firstSegmentEnd - start === 1 && text[start] === '~';
    if (firstSegmentIsTilde) return inner > 0 || lastSegmentFull;
    const userFolderFirst = isUserFolder(text, start, firstSegmentEnd) && (inner > 0 || lastSegmentFull);
    const userFolderInner = this.nextUserFolder[first + 1] < last || (this.nextUserFolder[first + 1] === last && lastSegmentFull);
    if (userFolderFirst || userFolderInner) return true;
    // `./x`, `../x`, and a `/` inside running text (`客户资料/合同.pdf`,
    // `已保存到/tmp/a.png`, `e.g./tmp/x`): text, unless it went through a user's folder above.
    if (firstSegmentEnd > start || TEXT_BEFORE_SLASH.test(before)) return false;
    const names = inner + (lastSegmentFull ? 1 : 0);
    if (names >= 2) return true;
    if (names === 0) return false;
    const name = lastSegmentFull ? text.slice(this.runEnds[last], end) : text.slice(this.runEnds[last - 1], this.runStarts[last]);
    return loneNameCounts && !DIVISOR_BEFORE.test(before) && (FILE_NAME.test(name) || ASCII_NAME.test(name));
  }

  /** The index of the first run that ends after `position`. */
  private firstRunEndingAfter(position: number): number {
    let low = 0;
    let high = this.runEnds.length;
    while (low < high) {
      const middle = (low + high) >> 1;
      if (this.runEnds[middle] > position) high = middle;
      else low = middle + 1;
    }
    return low;
  }
}

/** Whether a whole piece of text is a path on this machine; see `PathStretch.isLocal`. */
function isLocalPosixPath(path: string, before: string, loneNameCounts: boolean): boolean {
  return new PathStretch(path, 0, path.length).isLocal(0, path.length, before, loneNameCounts);
}

/**
 * Read a path from `start` to where it stops, and index what was read. A path
 * stops at `PATH_STOP`, except that names under a user's folder (`~` included)
 * may hold several spaces (`C:\Users\Zhang San\AppData\…`,
 * `…/Library/Application Support/…`, `My Great Folder/contract.pdf`): at a
 * space the path goes on when `nameContinues` finds its end in the next few
 * words. A space right after a separator ends the path.
 */
function readPath(text: string, start: number): PathStretch {
  let end = start;
  let continued = false;
  // The segment being read: where it starts and whether it holds a dot.
  let segmentStart = start;
  let segmentHasDot = false;
  // Whether the segment before the last separator is a user's folder (or a leading `~`),
  // and whether the path has gone on past such a folder: it is then under a user's folder.
  let afterUserFolder = false;
  let underUser = false;
  while (end < text.length) {
    const character = text[end];
    if (!PATH_STOP.test(character)) {
      if (isSeparator(character)) {
        if (end === start || !isSeparator(text[end - 1])) {
          afterUserFolder = isUserFolder(text, segmentStart, end) || (segmentStart === start && end === start + 1 && text[start] === '~');
        }
        segmentStart = end + 1;
        segmentHasDot = false;
      } else {
        if (afterUserFolder) underUser = true;
        if (character === '.') segmentHasDot = true;
      }
      end++;
      continue;
    }
    if (character !== ' ') break;
    if (!underUser || end === segmentStart || !nameContinues(text, end, segmentHasDot)) break;
    continued = true;
    end++;
  }
  return new PathStretch(text, start, end, continued);
}

/**
 * Replace every path that a start pattern finds, when `redact` says it is
 * local. A start inside the stretch that the path before it was read over
 * ends where that path ends, so the stretch is read once for all of them.
 * A path that went on past a space (only one under a user's folder does) is
 * the exception: a start inside it may lie past that folder and stop at the
 * first space, so it reads its own path.
 */
function replacePaths(
  text: string,
  starts: RegExp,
  redact: (stretch: PathStretch, start: number, end: number, before: string) => boolean,
): string {
  let output = '';
  let cursor = 0;
  let stretch: PathStretch | undefined;
  starts.lastIndex = 0;
  for (let match = starts.exec(text); match; match = starts.exec(text)) {
    const start = match.index;
    if (start < cursor) continue;
    if (!stretch || start >= stretch.to || stretch.continued) stretch = readPath(text, start);
    const end = stretch.end(start);
    if (!redact(stretch, start, end, text[start - 1] ?? '')) continue;
    output += `${text.slice(cursor, start)}[REDACTED:path]`;
    cursor = end;
    starts.lastIndex = end;
  }
  return output + text.slice(cursor);
}

/**
 * POSIX paths: a `/` not right after an ASCII letter, digit or `_`, a
 * combining mark, `/` or `<`, and not followed by another `/` (a JSON-escaped
 * `\/` counts); `~/` not right after a letter or digit of any script (`元~/月` is a
 * price); `./` and `../` not right after an ASCII word or a dot. Where a `~` or
 * a `.` starts no path, the `/` after it is still a start (`已保存到~/a.png`,
 * `file./Users/a`). Chinese text may run right up to a `/`, `./` or `../`
 * (`已保存到/Users/a.png`, `已保存到./Users/a.png`). A `/` right after Chinese
 * text, a dot or a hyphen starts a path that `isLocalPosixPath` redacts only
 * when it goes through a user's folder.
 */
const POSIX_PATH_START = /(?<![A-Za-z0-9_\p{M}/<])\/(?!\/)|(?<![\p{L}\p{N}\p{M}_.~/\\-])~(?=[\\/])|(?<![A-Za-z0-9_\p{M}.~/\\-])(?:\.\.?[\\/])+/gu;

/**
 * A URL needs no rule of its own. The `//` after its scheme and a `/` right
 * after an ASCII letter, digit or `_` start no path, so the URL's own path
 * stays (`https://host/Users/x`); a path written right after the URL, after any
 * other character, is found as in any other text (`https://h/x，/Users/a`,
 * `https://h/x,/Users/a`), and so is a path in its query or fragment
 * (`?file=/Users/a`, `#/Users/a`).
 */
function redactLocalPaths(text: string): string {
  const fileUrls = replacePaths(text, FILE_URL_PATH_START, (_, start, end) => end > start);
  const windows = replacePaths(fileUrls, WINDOWS_PATH_START, () => true);
  const unc = replacePaths(windows, UNC_PATH_START, () => true);
  return replacePaths(unc, POSIX_PATH_START, (stretch, start, end, before) => stretch.isLocal(start, end, before, true));
}

/**
 * Redact local filesystem paths and inline media from transport/telemetry
 * text, and nothing else: the text is often a document the model must read
 * exactly. A path is a drive letter (`C:\…`), a UNC share (`\\server\share`),
 * the path of a `file://` URL, a POSIX path (any root; see `isLocalPosixPath`
 * for the shapes that count), `~/…`, or any path through a user's folder
 * (`…/Users/<name>`, `…/home/<name>`, in any case), in running text or in a
 * URL's query or fragment. Colon-prefixed labels like `output:/tmp/a.png`
 * count; an angle-bracketed path may hold spaces (`</Users/a b.png>`) while
 * HTML closing tags such as `</div>` stay. A slash inside an ASCII word, a
 * number or a URL's own path (`https://host/Users/x`, `and/or`, `2026/09/28`)
 * starts no path; one inside Chinese text (`元/年`, `首页/Home`) starts one only
 * through a user's folder.
 * Not redacted: a path that passes through no user's folder and either starts
 * with `./` or `../` (`./secret/keys.txt`) or starts with a `/` right after a
 * letter or digit outside ASCII, a dot or a hyphen (`客户资料/合同.pdf`,
 * `已保存到/tmp/a.png`, `e.g./tmp/a`); a UNC host name without a share
 * (`\\fileserver`); and a lone path name that is neither a file name nor a
 * plain ASCII name (`/客户资料`, `/123`; `/tmp` and `/合同.pdf` are redacted).
 * A path through `Users/<name>` or `home/<name>` is redacted in every one of
 * these forms (from its `/` where the `.` or `~` before it starts no path:
 * `file./Users/a` gives `file.[REDACTED:path]`), which also takes a project
 * folder named `home` for a user's folder (`./src/pages/home/index.tsx`,
 * `首页/home/index.tsx`).
 */
export function redactSensitiveMediaText(value: string): string {
  return redactLocalPaths(redactInlineMediaPayloads(value).replace(ANGLE_PATH, (whole, inner: string) => (
    /^[A-Za-z]:|^\\\\/.test(inner) || isLocalPosixPath(inner, '', false) ? '<[REDACTED:path]>' : whole
  )));
}
