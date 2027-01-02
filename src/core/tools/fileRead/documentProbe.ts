import type { ReadFileContext } from '@/core/tools/fileOperationHost';
import { isWindows } from '@/utils/platform';
import { format, getI18n } from '@/i18n';
import type { TranslationDict } from '@/i18n/types';
import { redactSensitiveMediaText } from '@/core/security/redaction';
import { invokeTaskCommand, isTaskCommandAbortedError } from '../helpers/scopedCommand';
import type { CommandOutput } from '../helpers/toolHelpers';

/**
 * One Python program that looks inside documents for read_file.
 *
 * It runs on the bundled Python (pypdfium2, Pillow) and answers one operation
 * per call with one JSON object on stdout:
 *
 * - `pdf-read`: per-page facts (text amount, garbled or OCR text layer, image
 *   objects and the share of the page they cover, vector paths), the page text,
 *   and JPEG renders of the requested pages (or of every page of a short
 *   document), each with rulers on its top and left edges in page fractions.
 *   An OCR layer whose lines were written in no order (they keep jumping back
 *   up the page) is given as lines sorted by their place on the page; any
 *   other text keeps the order its producer wrote it in.
 * - `pdf-view`: one page, optionally turned and a region of it, rendered at
 *   the scale the region needs, with the text the text layer holds inside it.
 *   The page is turned first: a region is given on the turned page, the way
 *   the model sees it, and the rulers mark that page's fractions.
 * - `image-view`: the same for a raster image file (EXIF orientation applied).
 * - `office-image`: pictures embedded in a .docx/.xlsx/.pptx, named by their
 *   zip part, rendered like `image-view`.
 *
 * The program never writes a file. It is passed with `python -c`, without its
 * comment lines, so it stays well under the 32,768-character argument limit of
 * the file processor, and it holds no backtick and no `${` (it lives in a raw
 * template literal). The file
 * is its last argument and is read by content, never by name: the file
 * processor hands it a copy named `input`. Its time budgets keep it inside the
 * processor's 30 s limit, and its image budget keeps stdout under the ~2 MB a
 * command may print.
 */
const PROBE_SOURCE = String.raw`import sys, json, io, re, time, base64
T0 = time.time()
A = sys.argv
OP, O, SRC = A[1], json.loads(A[2] or '{}'), A[3]


def emit(o):
    sys.stdout.buffer.write(json.dumps(o, ensure_ascii=False, separators=(',', ':')).encode('utf-8', 'replace'))
    sys.stdout.flush()


def font(size):
    from PIL import ImageFont
    # The bundled Pillow (python-requirements.in) takes a size here; 10.1 was the first that did.
    return ImageFont.load_default(size=size)


def nice_step(span):
    for s in (0.1, 0.05, 0.02, 0.01, 0.005, 0.002, 0.001):
        if span / s >= 4:
            return s
    return 0.001


def label(v, step):
    d = len(('%g' % step).split('.')[1]) if step < 1 else 0
    t = '%.*f' % (d, v)
    return t[1:] if t.startswith('0.') and d > 1 else t


def rulers(im, hx, vy):
    # hx / vy: the page fractions at the left/right and top/bottom edges
    from PIL import Image, ImageDraw
    w, h = im.size
    L, M = 36, 20
    out = Image.new('RGB', (w + L + 8, h + M + 6), 'white')
    out.paste(im, (L, M))
    d = ImageDraw.Draw(out)
    f = font(12)
    for horiz, (a, b) in ((True, hx), (False, vy)):
        lo, hi = min(a, b), max(a, b)
        step = nice_step(hi - lo)
        k = int(lo / step - 1e-9) + 1 if lo > 0 else 0
        while k * step <= hi + 1e-9:
            v = k * step
            for sub, ln in ((v, 6), (v + step / 2, 3)):
                if sub > hi + 1e-9 or sub < lo - 1e-9:
                    continue
                r = (sub - a) / (b - a) if b != a else 0
                if horiz:
                    x = L + r * (w - 1)
                    d.line([(x, M - ln), (x, M - 1)], fill='black')
                else:
                    y = M + r * (h - 1)
                    d.line([(L - ln, y), (L - 1, y)], fill='black')
            t = label(v, step)
            tw = d.textlength(t, font=f)
            r = (v - a) / (b - a) if b != a else 0
            if horiz:
                x = min(max(L + r * (w - 1) - tw / 2, 0), L + w + 6 - tw)
                d.text((x, 1), t, fill='black', font=f)
            else:
                y = min(max(M + r * (h - 1) - 7, M - 6), M + h - 8)
                d.text((L - 8 - tw, y), t, fill='black', font=f)
            k += 1
    return out


def unturn(region, rot):
    # region is given on the page as turned by rot degrees clockwise; this is the same box on the unturned page
    u0, v0, u1, v1 = region
    return {0: (u0, v0, u1, v1), 90: (v0, 1 - u1, v1, 1 - u0), 180: (1 - u1, 1 - v1, 1 - u0, 1 - v0), 270: (1 - v1, u0, 1 - v0, u1)}[rot]


def ruled(reg):
    # the rulers of a view mark fractions of the turned page or picture
    return ((reg[0], reg[2]), (reg[1], reg[3]))


def turn(im, rot):
    from PIL import Image
    T = Image.Transpose
    return im.transpose({90: T.ROTATE_270, 180: T.ROTATE_180, 270: T.ROTATE_90}[rot]) if rot else im


# raster formats only: Pillow also opens EPS/PS (Ghostscript) and other vector or odd formats from untrusted documents
# (a multi-picture MPO photo is opened by the JPEG opener; Pillow registers no opener named MPO,
# and naming one here made every file that is no picture end in KeyError instead of Pillow's own answer)
RASTER = ['PNG', 'JPEG', 'GIF', 'BMP', 'TIFF', 'WEBP', 'ICO']


def jbytes(t):
    return len(json.dumps(t, ensure_ascii=False).encode('utf-8', 'surrogatepass')) - 2


def jpeg(im, budget):
    # the image as base64 JPEG within budget characters, smaller or coarser if it must be; None if nothing fits
    from PIL import Image
    for side, q in ((0, 82), (0, 68), (0.8, 62), (0.65, 58), (0.5, 55)):
        img = im if not side else im.resize((max(1, int(im.width * side)), max(1, int(im.height * side))), Image.LANCZOS)
        b = io.BytesIO()
        img.save(b, 'JPEG', quality=q, optimize=True)
        s = base64.b64encode(b.getvalue()).decode('ascii')
        if len(s) <= budget:
            return {'data': s, 'w': img.width, 'h': img.height}
    return None


def norm_region(r):
    if not r:
        return (0.0, 0.0, 1.0, 1.0)
    x0, y0, x1, y1 = [min(1.0, max(0.0, float(v))) for v in r]
    if x1 - x0 < 0.005 or y1 - y0 < 0.005:
        raise ValueError('region is empty: x1 must be greater than x0 and y1 greater than y0')
    return (x0, y0, x1, y1)


BAD = re.compile('[�-\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]')


def pdf_open():
    import pypdfium2 as pdfium
    try:
        return pdfium.PdfDocument(SRC)
    except pdfium.PdfiumError as e:
        m = str(e).lower()
        if 'password' in m or 'security' in m:
            raise RuntimeError('password-protected')
        raise


def pdf_stats(page, c, ct):
    W, H = page.get_size()
    area = max(W * H, 1.0)
    cnt = {'img': 0, 'path': 0, 'text': 0, 'inv': 0, 'ia': 0.0, 'seen': 0}
    L, B, R, T = ct.c_float(), ct.c_float(), ct.c_float(), ct.c_float()

    def walk(parent, form, depth):
        m = c.FPDFFormObj_CountObjects(parent) if form else c.FPDFPage_CountObjects(parent)
        for j in range(m):
            if cnt['seen'] > 60000:
                return
            cnt['seen'] += 1
            o = c.FPDFFormObj_GetObject(parent, j) if form else c.FPDFPage_GetObject(parent, j)
            t = c.FPDFPageObj_GetType(o)
            if t == c.FPDF_PAGEOBJ_PATH:
                cnt['path'] += 1
            elif t == c.FPDF_PAGEOBJ_TEXT:
                cnt['text'] += 1
                if c.FPDFTextObj_GetTextRenderMode(o) == c.FPDF_TEXTRENDERMODE_INVISIBLE:
                    cnt['inv'] += 1
            elif t == c.FPDF_PAGEOBJ_IMAGE:
                cnt['img'] += 1
                if c.FPDFPageObj_GetBounds(o, L, B, R, T):
                    cnt['ia'] += abs(R.value - L.value) * abs(T.value - B.value)
            elif t == c.FPDF_PAGEOBJ_FORM and depth < 6:
                walk(o, True, depth + 1)
    walk(page.raw, False, 0)
    tp = page.get_textpage()
    text = tp.get_text_range().replace('\r\n', '\n').replace('\r', '\n')
    n = tp.count_chars()
    err = 0
    for k in range(min(n, 20000)):
        if c.FPDFText_HasUnicodeMapError(tp.raw, k) == 1:
            err += 1
    core = re.sub(r'\s', '', text)
    bad = (len(BAD.findall(core)) + err) / max(len(core), 1)
    share = min(1.0, cnt['ia'] / area)
    return {
        'w': round(W, 1), 'h': round(H, 1), 'chars': len(core),
        'garbled': len(core) >= 20 and bad >= 0.08,
        'ocr': cnt['text'] > 0 and cnt['inv'] >= 0.8 * cnt['text'] and share >= 0.5,
        'images': cnt['img'], 'image_share': round(share, 3), 'paths': cnt['path'],
    }, text, tp


def ocr_text(page, tp, c, ct, box=None):
    # An OCR layer comes in the order its producer wrote its text objects, on many scans no order at all.
    # When the objects jump back up the page again and again, this is their text as lines sorted by place
    # (only lines in box, page fractions as displayed); None keeps pdfium's order.
    if not hasattr(c, 'FPDFText_GetTextObject'):
        return None
    W, H = page.get_size()
    D, DH = 10000, max(1, int(10000 * H / W))
    q = [ct.c_double() for _ in range(4)]
    dx, dy = ct.c_int(), ct.c_int()
    runs, obj = [], None
    for i in range(tp.count_chars()):
        o = ct.cast(c.FPDFText_GetTextObject(tp.raw, i), ct.c_void_p).value
        if o and o != obj:
            obj = o
            runs.append([i, 0, ''])
        if runs:
            u = c.FPDFText_GetUnicode(tp.raw, i)
            runs[-1][1] = i + 1 - runs[-1][0]
            runs[-1][2] += chr(u) if 31 < u < 0x110000 else ''
    L = []
    for i, n, s in runs:
        p = []
        for k in range(c.FPDFText_CountRects(tp.raw, i, n) if s.strip() else 0):
            if c.FPDFText_GetRect(tp.raw, k, *q):
                for a, b in ((0, 1), (2, 3)):
                    c.FPDF_PageToDevice(page.raw, 0, 0, D, DH, 0, q[a].value, q[b].value, dx, dy)
                    p.append((dx.value / D, dy.value / DH))
        if p:
            L.append((min(y for _, y in p), min(x for x, _ in p), max(x for x, _ in p), max(y for _, y in p), s.strip()))
    t = 0.006
    ups = sum(1 for a, b in zip(L, L[1:]) if b[0] < a[0] - t)
    flat = sum(len(r[4]) for r in L if (r[2] - r[1]) * W >= (r[3] - r[0]) * H)
    if ups < 3 or ups < 0.15 * (len(L) - 1) or flat < 0.8 * sum(len(r[4]) for r in L):
        return None
    out = []
    for r in sorted(L):
        # a line's top is where it starts; some OCR layers stretch the rest of its box downwards
        if box and not (box[0] <= (r[1] + r[2]) / 2 <= box[2] and box[1] - t <= r[0] <= box[3] - t):
            continue
        if out and r[0] - out[-1][0] <= t:
            out[-1][1].append(r[1:])
        else:
            out.append((r[0], [r[1:]]))
    return '\n'.join(' '.join(p[-1] for p in sorted(ln)) for _, ln in out)


def render_page(page, scale, crop=(0, 0, 0, 0)):
    return page.render(scale=scale, crop=crop, may_draw_forms=True).to_pil().convert('RGB')


def pdf_read():
    import pypdfium2 as pdfium, pypdfium2.raw as c, ctypes as ct
    doc = pdf_open()
    n = len(doc)
    req = []
    for a, b in O.get('pages') or []:
        for p in range(a, min(n, b or n) + 1):
            if p not in req:
                req.append(p)
    explicit = bool(O.get('pages'))
    if explicit and not req:
        raise ValueError('pages names no page of this document, which has %d pages' % n)
    req = req or list(range(1, n + 1))
    # text budget in characters and in bytes of the JSON form history keeps (a quote or line break takes two), whichever runs out first
    budget, bbudget = O.get('text_chars', 100000), O.get('text_bytes', 200000)
    pages, used, bused, cut, cut_from, late = [], 0, 0, None, 0, None
    # text_from: where in the first page's text this read starts, so a page longer than the budget is read on from the place its last chunk ended
    start = max(0, int(O.get('text_from') or 0))
    for p in req:
        if time.time() - T0 > O.get('stats_seconds', 14):
            late = p
            break
        page = doc[p - 1]
        s, text, tp = pdf_stats(page, c, ct)
        if s['ocr']:
            text = ocr_text(page, tp, c, ct) or text
        tp.close()
        page.close()
        s['n'] = p
        if not pages and start:
            text = text[start:]
            s['text_from'] = start
        if cut is None:
            room = budget - used
            t = text[:room]
            if jbytes(t) > bbudget - bused:
                lo, hi = 0, len(t)
                while lo < hi:
                    mid = (lo + hi + 1) // 2
                    if jbytes(t[:mid]) <= bbudget - bused:
                        lo = mid
                    else:
                        hi = mid - 1
                t = t[:lo]
            if len(t) < len(text) and pages:
                cut = p
            else:
                s['text'] = t
                used += len(t)
                bused += jbytes(t)
                if len(t) < len(text):
                    s['text_cut'] = True
                    cut = p
                    cut_from = (start if s.get('text_from') else 0) + len(t)
        pages.append(s)
    sel = []
    if O.get('render'):
        if explicit:
            sel = pages[:O.get('max_render', 4)]
        elif n <= O.get('render_all_at_most', 3):
            # a short document: the pages that need a look (the same rule as pdfRead.ts), or all when no rule is given
            R = O.get('look')
            sel = [s for s in pages if not R or s['chars'] < R['littleText'] or s['garbled'] or s['image_share'] >= R['imageShare']
                   or s['paths'] >= R['drawingPaths'] or (s['chars'] < R['figureText'] and (s['images'] > 0 or s['paths'] >= R['figurePaths']))]
    left = O.get('image_chars', 1300000)
    for i, s in enumerate(sel):
        if time.time() - T0 > O.get('render_seconds', 22):
            s['skip'] = 'time'
            continue
        try:
            page = doc[s['n'] - 1]
            im = render_page(page, O.get('side', 1400) / max(s['w'], s['h'], 1))
            page.close()
            got = jpeg(rulers(im, (0, 1), (0, 1)), left // (len(sel) - i))
            if got:
                s['img'] = got
                left -= len(got['data'])
            else:
                s['skip'] = 'size'
        except (pdfium.PdfiumError, MemoryError) as e:
            # pdfium could not load or draw this page, or there was no memory for its picture: the
            # other pages are still read. Any other exception is a defect and ends the read.
            s['skip'] = 'error: %s' % (str(e) or type(e).__name__)
    emit({'ok': True, 'pages': n, 'unexamined_from': late, 'text_cut_at': cut, 'text_cut_from': cut_from, 'list': pages, 'seconds': round(time.time() - T0, 2)})


def scan_density(page, c, ct):
    # pixels per point of the largest picture on the page when it covers half the page or more (a scan), else None
    if not hasattr(c, 'FPDFImageObj_GetImagePixelSize'):
        return None
    W, H = page.get_size()
    L, B, R, T = ct.c_float(), ct.c_float(), ct.c_float(), ct.c_float()
    pw, ph = ct.c_uint(), ct.c_uint()
    best = [0.0, 0]

    def walk(parent, form, depth):
        m = c.FPDFFormObj_CountObjects(parent) if form else c.FPDFPage_CountObjects(parent)
        for j in range(min(m, 20000)):
            o = c.FPDFFormObj_GetObject(parent, j) if form else c.FPDFPage_GetObject(parent, j)
            t = c.FPDFPageObj_GetType(o)
            if t == c.FPDF_PAGEOBJ_IMAGE and c.FPDFPageObj_GetBounds(o, L, B, R, T) and c.FPDFImageObj_GetImagePixelSize(o, pw, ph):
                area = abs(R.value - L.value) * abs(T.value - B.value)
                if area > best[0]:
                    best[0], best[1] = area, pw.value * ph.value
            elif t == c.FPDF_PAGEOBJ_FORM and depth < 6:
                walk(o, True, depth + 1)
    walk(page.raw, False, 0)
    if best[0] < 0.5 * W * H or not best[1]:
        return None
    return (best[1] / best[0]) ** 0.5


def pdf_view():
    import pypdfium2.raw as c, ctypes as ct
    doc = pdf_open()
    n = len(doc)
    p = O.get('page')
    if p is None:
        if n > 1:
            raise ValueError('region and rotate show one page: pass pages with one page number (this document has %d pages)' % n)
        p = 1
    if not 1 <= p <= n:
        raise ValueError('page %d does not exist; the document has %d pages' % (p, n))
    reg, rot = norm_region(O.get('region')), int(O.get('rotate') or 0)
    page = doc[p - 1]
    s, _, tp = pdf_stats(page, c, ct)
    s['n'] = p
    W, H = page.get_size()
    x0, y0, x1, y1 = unturn(reg, rot)
    # region corners in page space, through the page's own rotation
    DW = 10000
    DH = max(1, int(DW * H / W))
    px, py = ct.c_double(), ct.c_double()
    xs, ys = [], []
    for dx, dy in ((x0, y0), (x1, y0), (x0, y1), (x1, y1)):
        c.FPDF_DeviceToPage(page.raw, 0, 0, DW, DH, 0, int(dx * DW), int(dy * DH), px, py)
        xs.append(px.value)
        ys.append(py.value)
    text = ocr_text(page, tp, c, ct, (x0, y0, x1, y1)) if s['ocr'] else None
    if text is None:
        text = tp.get_text_bounded(min(xs), min(ys), max(xs), max(ys)).replace('\r\n', '\n').replace('\r', '\n')
    text = text.strip()
    limit = O.get('text_chars', 20000)
    tp.close()
    got, zoom = None, None
    hx, vy = ruled(reg)
    if O.get('render', True):
        side = O.get('side', 1600)
        scale = min(side / max((x1 - x0) * W, (y1 - y0) * H, 1), 16.0)
        im = render_page(page, scale, (x0 * W, (1 - y1) * H, (1 - x1) * W, y0 * H))
        got = jpeg(rulers(turn(im, rot), hx, vy), O.get('image_chars', 1300000))
        # how many times the view enlarges the scan's own pixels
        d = scan_density(page, c, ct)
        zoom = round(scale / d, 1) if d else None
    page.close()
    emit({'ok': True, 'pages': n, 'page': s, 'region': reg, 'rotate': rot, 'rulers': [hx, vy], 'img': got, 'text': text[:limit], 'text_cut': len(text) > limit, 'text_chars': len(text), 'scan_zoom': zoom})


# load() opens the picture. Pillow reports a file it cannot read under many exception types
# (OSError, SyntaxError, ValueError, struct.error, EOFError, ...), so whatever it raises while the
# picture is opened and decoded is the file's: the answer is then {'error': what Pillow raised}.
# Only Pillow's own calls are inside that try (exif_transpose returns a decoded copy, so the
# pixels are read there). An exception anywhere else is a defect of this program and stays one.
def view(load, budget):
    from PIL import Image, ImageOps
    reg, rot, side = norm_region(O.get('region')), int(O.get('rotate') or 0), O.get('side', 1600)
    x0, y0, x1, y1 = unturn(reg, rot)
    need = int(side / min(x1 - x0, y1 - y0))
    try:
        im = load()
        fmt = im.format
        if getattr(im, 'n_frames', 1) > 1:
            im.seek(0)
        # the picture's own size, upright: draft() decodes a JPEG at a fraction of it
        W, H = im.size
        if fmt == 'JPEG':
            im.draft('RGB', (need, need))
        stored = im.size
        im = ImageOps.exif_transpose(im)
    except Exception as e:
        return {'error': ('%s: %s' % (type(e).__name__, e)).rstrip(': ')}
    if im.size != stored:
        W, H = H, W
    if im.mode in ('RGBA', 'LA', 'P', 'PA'):
        im = im.convert('RGBA')
        bg = Image.new('RGB', im.size, 'white')
        bg.paste(im, mask=im.split()[-1])
        im = bg
    im = im.convert('RGB')
    w, h = im.size
    box = (int(x0 * w), int(y0 * h), max(int(x0 * w) + 1, round(x1 * w)), max(int(y0 * h) + 1, round(y1 * h)))
    im = im.crop(box)
    k = min(side / max(im.size), 4.0 if O.get('region') else 2.0)
    if abs(k - 1) > 0.01:
        im = im.resize((max(1, round(im.width * k)), max(1, round(im.height * k))), Image.LANCZOS)
    hx, vy = ruled(reg)
    return {'size': [W, H], 'format': fmt, 'region': reg, 'rotate': rot, 'rulers': [hx, vy], 'img': jpeg(rulers(turn(im, rot), hx, vy), budget), 'zoom': round(k, 1)}


def image_view():
    from PIL import Image
    Image.MAX_IMAGE_PIXELS = 250000000
    v = view(lambda: Image.open(SRC, formats=RASTER), O.get('image_chars', 1300000))
    emit({'ok': False, 'error': 'Unopenable', 'message': v['error']} if 'error' in v else dict(v, ok=True))


def office_image():
    import zipfile
    from PIL import Image
    Image.MAX_IMAGE_PIXELS = 250000000
    z = zipfile.ZipFile(SRC)
    parts, out = O.get('parts') or [], []
    left = O.get('image_chars', 1300000)
    for k, part in enumerate(parts):
        if time.time() - T0 > O.get('render_seconds', 22):
            out.append({'error': 'not rendered in the time available'})
            continue
        # reading the part is part of opening the picture, so a part that is not in the file is
        # that picture's error too; the other pictures are still drawn
        v = view(lambda: Image.open(io.BytesIO(z.read(part)), formats=RASTER), left // (len(parts) - k))
        left -= len(v['img']['data']) if v.get('img') else 0
        out.append(v)
    emit({'ok': True, 'views': out})


try:
    {'pdf-read': pdf_read, 'pdf-view': pdf_view, 'image-view': image_view, 'office-image': office_image}[OP]()
except Exception as e:
    emit({'ok': False, 'error': type(e).__name__, 'message': str(e)[:500]})
`;

/** The program as it is passed: without its comment lines and blank lines, which only the source needs. */
export const DOCUMENT_PROBE_SCRIPT = PROBE_SOURCE.replace(/^[ \t]*#.*\n/gm, '').replace(/\n{2,}/g, '\n');

/** A JPEG the probe returns, as base64. */
export interface ProbeImage {
  data: string;
  w: number;
  h: number;
}

/** What the probe found on one PDF page. */
export interface PdfPageFacts {
  n: number;
  /** Page size in points, as displayed (after the page's own rotation). */
  w: number;
  h: number;
  /** Non-whitespace characters in the text layer. */
  chars: number;
  /** Many replacement, private-use or control characters, or characters without a Unicode mapping. */
  garbled: boolean;
  /** The text is an invisible layer over a scanned image: OCR output. */
  ocr: boolean;
  images: number;
  /** Share of the page that image objects cover (0–1). */
  image_share: number;
  /** Vector path objects (lines, curves, shapes). */
  paths: number;
}

export interface PdfPageProbe extends PdfPageFacts {
  /** Absent once the text budget ran out. */
  text?: string;
  text_cut?: boolean;
  /** Where in the page's text this read starts (the page was read on from there). */
  text_from?: number;
  img?: ProbeImage;
  /** Why a page chosen for rendering came back without an image: `size`, `time`, or `error: …` (pdfium could not load or draw it, or memory ran out). */
  skip?: string;
}

export interface PdfReadProbe {
  ok: true;
  pages: number;
  /** The first requested page the time budget left unexamined. */
  unexamined_from: number | null;
  /** The page at which the text budget ran out (its text is cut or absent). */
  text_cut_at: number | null;
  /** Where in that page's text the unread part begins (0 when the page itself was left out whole). */
  text_cut_from: number;
  list: PdfPageProbe[];
  seconds: number;
}

/** Corners of a view in page or picture fractions: [x0, y0, x1, y1]. */
export type Region = [number, number, number, number];

/** The page fractions at the start and end of the top ruler, then of the left ruler. */
export type Rulers = [[number, number], [number, number]];

export interface PdfViewProbe {
  ok: true;
  pages: number;
  page: PdfPageFacts;
  region: Region;
  rotate: number;
  rulers: Rulers;
  img: ProbeImage | null;
  /** Text layer characters inside the region, up to the limit. */
  text: string;
  /** The region holds more text than `text` shows. */
  text_cut: boolean;
  /** Characters of text the region holds, shown or not. */
  text_chars: number;
  /** On a scanned page: how many times the view enlarges the scan's own pixels. */
  scan_zoom?: number | null;
}

export interface ImageViewProbe {
  /** Size of the whole picture in pixels, after its EXIF orientation. */
  size: [number, number];
  region: Region;
  rotate: number;
  rulers: Rulers;
  img: ProbeImage | null;
  /** How many times the view enlarges the picture's own pixels. */
  zoom?: number;
}

export interface RasterViewProbe extends ImageViewProbe {
  ok: true;
  format: string | null;
}

export interface OfficeImageProbe {
  ok: true;
  /**
   * One entry per requested part, in order. `error` says why that one picture is missing: what
   * Pillow raised while opening or decoding it, or that the time ran out before its turn.
   */
  views: Array<ImageViewProbe | { error: string }>;
}

export type ProbeOperation = 'pdf-read' | 'pdf-view' | 'image-view' | 'office-image';

export type ProbeOutcome<T> =
  | { status: 'ok'; value: T }
  /**
   * The program ran and reported an exception (`error` is its Python name). Which names say
   * something about the file or the request is the operation's to know (the PDF reader:
   * `PdfiumError`, `ValueError`, a password; the picture view: `PICTURE_UNOPENABLE`). Any other
   * is a defect of the program and fails the read: the PDF reader says so in its own result
   * (`pdfReaderFailed`), every other operation throws it (`readerDefect`).
   */
  | { status: 'failed'; error: string; message: string }
  /**
   * A limit stopped the program before it answered: the host's time limit, or more output than a
   * command may print. A smaller request (fewer pages, a smaller region) can succeed.
   */
  | { status: 'limit'; detail: string }
  /** The file is larger than the host's file processor takes; nothing ran. */
  | { status: 'tooLarge'; bytes: number; limit: number }
  | { status: 'aborted' };

/**
 * The largest file the host's file processor copies for a program
 * (`electron/fileProcessorHost.cjs`); a larger one is refused before any
 * program starts.
 */
export const PROCESSOR_MAX_INPUT_BYTES = 64 * 1024 * 1024;

/**
 * Seconds the host gives the program before it is killed: the command
 * runner's timeout here, and the file processor's fixed 30 s. The program's
 * own time budgets (`stats_seconds`, `render_seconds`) stop it early enough to
 * answer, with what it did not get to, before this.
 */
export const PROBE_TIMEOUT_SECONDS = 30;

const COMMAND_PREFIX: Record<ProbeOperation, string> = {
  'pdf-read': 'read-pdf',
  'pdf-view': 'view-pdf',
  'image-view': 'view-image',
  'office-image': 'view-office-image',
};

/**
 * The probe operations a read_file running in the sidecar asks the shell to
 * run: an Office read's picture renders (fileRead/index.ts,
 * `readFileNeedsHostProcess`). PDF reads and region or rotate views of a
 * picture file run in the shell.
 */
export const SIDECAR_PROBE_OPERATIONS: readonly ProbeOperation[] = ['office-image'];

/** The interpreter used for the probe on this platform (the host resolves it to the bundled one). */
function probePython(): string {
  return isWindows() ? 'python' : 'python3';
}

/**
 * Whether `run_argv_command` arguments are exactly a document probe of one
 * of `operations`: the probe program, unchanged, on the platform's Python,
 * with nothing that changes how the host runs it (working folder, sandbox,
 * extra writable paths, network). The shell lets the sidecar run this one
 * command (agentLoopRunner.ts, `native.invoke`): the program only reads the
 * file it is given and prints JSON.
 */
export function isDocumentProbeCommand(args: unknown, operations: readonly ProbeOperation[]): boolean {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return false;
  const record = args as Record<string, unknown>;
  const allowed = new Set(['program', 'args', 'timeout', 'commandId']);
  if (Object.keys(record).some((key) => !allowed.has(key))) return false;
  if (record.program !== probePython()) return false;
  if (record.timeout !== PROBE_TIMEOUT_SECONDS) return false;
  if (record.commandId !== undefined && typeof record.commandId !== 'string') return false;
  const argv = record.args;
  if (!Array.isArray(argv) || argv.length !== 5 || !argv.every((value) => typeof value === 'string')) return false;
  const [flag, program, operation, options, path] = argv as string[];
  if (flag !== '-c' || program !== DOCUMENT_PROBE_SCRIPT) return false;
  if (!(operations as readonly string[]).includes(operation)) return false;
  try {
    const parsed: unknown = JSON.parse(options);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
  } catch (err) {
    // Options that are not JSON are not the probe's; nothing else is expected from the parse.
    if (!(err instanceof SyntaxError)) throw err;
    return false;
  }
  return path.length > 0 && !path.startsWith('-');
}

/** What both command hosts append to stderr when they kill a program at its time limit (commandHost.cjs, lib.rs). */
const HOST_TIMEOUT_MARK = /\[Command timed out after \d+s and was killed\]\s*$/;
/** What the command host puts at the end of output it cut at its size limit (commandHost.cjs). */
const HOST_TRUNCATED_MARK = '[truncated: output too large]';

/**
 * How the Electron host refuses a command when the bundled interpreter is not on disk
 * (`requireFile` in electron/runtimeResolver.cjs: "Bundled Python executable is missing: <path>").
 * It refuses before it starts anything, so a missing interpreter reaches the reader as a
 * rejection, not as an exit code.
 */
const HOST_PYTHON_MISSING = /Bundled Python executable is missing/;

/**
 * The error for a reader that did not do its work: a fault of the installation or of the program, never of
 * the file. `detail` says what went wrong (`cleanProbeDetail` keeps local paths out of it).
 */
function readerError(detail: string, cause?: unknown): Error {
  return new Error(format(getI18n().toolResult.fileRead.readerFailed, { detail }), cause === undefined ? undefined : { cause });
}

/** The fixed notes of a reader fault, in the language of the text they go into. */
type ReaderNotes = TranslationDict['toolResult']['fileRead'];

/**
 * The error the program reports for a picture Pillow could not open or decode; its message is
 * the name and text of what Pillow raised.
 */
export const PICTURE_UNOPENABLE = 'Unopenable';

/**
 * The error for an exception the program reported that says nothing about the file: a defect
 * of the reader, said in the same words as a reader that could not run (the exception is the
 * detail), never told as a fault of the file.
 */
export function readerDefect(failure: { error: string; message: string }): Error {
  return readerError(failure.message ? `${failure.error}: ${failure.message}` : failure.error);
}

/**
 * What went wrong, in words that hold no local path: an interpreter's or a
 * library's error names the folders it looked in, which hold the user's name.
 * A missing library or interpreter is said in `notes`: the user's language for
 * a result the user sees, English for a line of the English manifest.
 */
export function cleanProbeDetail(detail: string, notes: ReaderNotes = getI18n().toolResult.fileRead): string {
  const library = /No module named '?([\w.]+)'?/.exec(detail)?.[1];
  if (library) return format(notes.pythonLibraryMissing, { library: library.split('.')[0] });
  // The host's message ends with the install path, which holds the user's name on Windows.
  if (HOST_PYTHON_MISSING.test(detail)) return notes.pythonMissing;
  if (/python[\w.]*(?:\.exe)?['"]?:?\s*(?:command not found|No such file or directory)|is not recognized as an internal or external command|spawn\s+.*python[^\s/\\]*\s+ENOENT/i.test(detail)) {
    return notes.pythonMissing;
  }
  return redactSensitiveMediaText(detail);
}

/**
 * Run one probe operation on a file. The path travels as the last argv
 * element and the options as JSON, never inside the program text.
 *
 * The outcomes are about the file or about a limit. Everything else is an
 * error and is thrown, because it is a fault of the installation or of the
 * program, not of the file: the command was refused or could not be started
 * (the host's rejection, thrown as it is, except that a missing interpreter is
 * worded like every other reader fault), Python or one of its libraries is missing, the
 * program ended with a non-zero exit code for any reason but the time limit,
 * or it printed something that is none of its answers. read_file reports a
 * thrown error as the read's error (`withDocumentReading`).
 */
export async function runDocumentProbe<T>(
  filePath: string,
  operation: ProbeOperation,
  options: Record<string, unknown>,
  context?: ReadFileContext,
): Promise<ProbeOutcome<T>> {
  const python = probePython();
  const optionsJson = JSON.stringify(options);
  let output: CommandOutput;
  try {
    if (context?.files) {
      // The processor refuses a larger copy with an error that says nothing of the size.
      const bytes = (await context.files.stat(filePath)).size;
      if (bytes > PROCESSOR_MAX_INPUT_BYTES) return { status: 'tooLarge', bytes, limit: PROCESSOR_MAX_INPUT_BYTES };
    }
    output = context?.files
      ? await context.files.runProcessor(filePath, python, ['-c', DOCUMENT_PROBE_SCRIPT, operation, optionsJson, null])
      : await invokeTaskCommand<CommandOutput>('run_argv_command', {
        program: python,
        args: ['-c', DOCUMENT_PROBE_SCRIPT, operation, optionsJson, filePath],
        timeout: PROBE_TIMEOUT_SECONDS,
      }, context, { commandIdPrefix: COMMAND_PREFIX[operation] });
  } catch (err) {
    // A stopped task is the one rejection with an outcome of its own; any other is thrown.
    if (isTaskCommandAbortedError(err)) return { status: 'aborted' };
    // A missing interpreter is the same fault whether the host refuses the command or a shell
    // answers 127: the same error, without the install path.
    const refusal = err instanceof Error ? err.message : String(err);
    if (HOST_PYTHON_MISSING.test(refusal)) throw readerError(cleanProbeDetail(refusal), err);
    throw err;
  }
  if (context?.abortSignal?.aborted) return { status: 'aborted' };
  const notes = getI18n().toolResult.fileRead;
  if (typeof output !== 'object' || output === null) throw readerError(notes.programGaveNoAnswer);
  const stderr = String(output.stderr ?? '');
  if (output.code !== 0) {
    if (HOST_TIMEOUT_MARK.test(stderr)) return { status: 'limit', detail: format(notes.programRanTooLong, { seconds: PROBE_TIMEOUT_SECONDS }) };
    const printed = stderr.trim().split('\n').slice(-3).join('\n').slice(0, 500);
    throw readerError(printed ? cleanProbeDetail(printed) : format(notes.programExitCode, { code: output.code }));
  }
  const stdout = String(output.stdout);
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    if (stdout.endsWith(HOST_TRUNCATED_MARK)) return { status: 'limit', detail: notes.programAnswerTooLarge };
    throw readerError(notes.programAnswerNotJson, err);
  }
  if (typeof parsed !== 'object' || parsed === null) throw readerError(notes.programAnswerUnknown);
  const record = parsed as Record<string, unknown>;
  if (record.ok === true) return { status: 'ok', value: parsed as T };
  const error = typeof record.error === 'string' ? record.error : 'Error';
  const message = typeof record.message === 'string' ? cleanProbeDetail(record.message) : '';
  // The program imports its libraries as it needs them and reports a failed import like any exception.
  if (error === 'ModuleNotFoundError' || error === 'ImportError') throw readerError(message || error);
  return { status: 'failed', error, message };
}

/** "67.4 MB" */
function megabytes(bytes: number): string {
  const value = bytes / (1024 * 1024);
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} MB`;
}

/** The error read_file gives for a file over the processor's limit. */
export function tooLargeError(fileName: string, bytes: number, limit: number): string {
  return format(getI18n().toolResult.fileRead.tooLarge, { name: fileName, size: megabytes(bytes), limit: megabytes(limit) });
}
