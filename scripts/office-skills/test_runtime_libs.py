"""Tests that the bundled Python carries the libraries the office skills use, and that the font helper of
the skills (office_env.py) reads real font files with the bundled fontTools.

Run by scripts/officeSkills.test.ts with the bundled Python.
"""
import glob
import importlib.util
import io
import json
import os
import re
import struct
import subprocess
import sys
import tempfile
import unittest
import zipfile
from unittest import mock

sys.dont_write_bytecode = True    # loading a skill's office_env.py must not leave a __pycache__ in the skill folder

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "builtin-skills"))


def script(skill, name):
    return os.path.join(ROOT, skill, "scripts", name)


def run(skill, name, *args, env=None, isolated=True):
    cmd = [sys.executable] + (["-I"] if isolated else []) + [script(skill, name), *args]
    proc = subprocess.run(cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                          env={**os.environ, **(env or {})})
    return proc.returncode, proc.stdout + proc.stderr


class Tmp(unittest.TestCase):
    def setUp(self):
        self._d = tempfile.TemporaryDirectory()
        self.dir = self._d.name

    def tearDown(self):
        self._d.cleanup()

    def p(self, name):
        return os.path.join(self.dir, name)


class RuntimeLibraryTests(unittest.TestCase):
    def test_lock_pins_dateutil_six_and_xlrd(self):
        lock = open(os.path.join(ROOT, "..", "electron", "runtime", "python-requirements.lock"), encoding="utf8").read()
        for pin in ("python-dateutil==2.9.0.post0", "six==", "xlrd==2.0.2"):
            self.assertIn(pin, lock)

    def test_pandas_handles_time_zones(self):
        import pandas as pd
        stamp = pd.Timestamp("2026-03-01 08:00", tz="Asia/Shanghai")
        self.assertEqual(stamp.tz_convert("UTC").hour, 0)
        self.assertEqual(pd.Series(pd.date_range("2026-01-01", periods=2, tz="UTC")).dt.tz_convert("Asia/Shanghai").dt.hour.tolist(), [8, 8])

    def test_pandas_reads_xls_through_xlrd(self):
        import pandas as pd
        frame = pd.read_excel(os.path.join(os.path.dirname(__file__), "fixtures", "sample.xls"))
        self.assertGreater(len(frame), 0)

    def test_matplotlib_draws_and_pypdfium2_reads_what_reportlab_wrote(self):
        import matplotlib
        matplotlib.use("Agg")
        import matplotlib.pyplot as plt
        import pypdfium2
        from reportlab.pdfgen import canvas

        with tempfile.TemporaryDirectory() as folder:
            picture = os.path.join(folder, "chart.png")
            plt.figure()
            plt.plot([1, 2, 3])
            plt.savefig(picture)
            plt.close()
            self.assertGreater(os.path.getsize(picture), 0)
            pdf = os.path.join(folder, "one-page.pdf")
            page = canvas.Canvas(pdf)
            page.drawString(72, 720, "one page")
            page.save()
            document = pypdfium2.PdfDocument(pdf)
            self.assertEqual(len(document), 1)
            document.close()


COPIES = sorted(glob.glob(os.path.join(ROOT, "*", "scripts", "office_env.py")))


def load(path):
    spec = importlib.util.spec_from_file_location("office_env_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def write_font(path, family, style="Regular", postscript=False):
    """A small font with real name records, built with fontTools: TrueType outlines, or PostScript (CFF) outlines."""
    from fontTools.fontBuilder import FontBuilder
    from fontTools.pens.t2CharStringPen import T2CharStringPen
    from fontTools.pens.ttGlyphPen import TTGlyphPen

    builder = FontBuilder(1000, isTTF=not postscript)
    builder.setupGlyphOrder([".notdef", "A"])
    builder.setupCharacterMap({0x41: "A"})
    if postscript:
        empty = T2CharStringPen(500, None).getCharString()
        builder.setupCFF(family.replace(" ", ""), {"FullName": family}, {".notdef": empty, "A": empty}, {})
    else:
        builder.setupGlyf({".notdef": TTGlyphPen(None).glyph(), "A": TTGlyphPen(None).glyph()})
    builder.setupHorizontalMetrics({".notdef": (500, 0), "A": (500, 0)})
    builder.setupHorizontalHeader(ascent=800, descent=-200)
    builder.setupNameTable({"familyName": family, "styleName": style})
    builder.setupOS2()
    builder.setupPost()
    builder.save(path)


class FontFilesReadByOfficeEnv(Tmp):
    """_names_in() and installed_fonts() of every office_env.py copy, on real and on damaged font files.

    A font file the machine has may be damaged, cut short, or not readable. Such a file is left out and the
    other fonts are still found; any other error has to surface."""

    def test_a_damaged_or_unreadable_font_file_is_left_out_and_the_good_one_is_found(self):
        if not COPIES:
            self.skipTest("no office skill with scripts/office_env.py in this checkout")
        good = self.p("AbuTestSans-Regular.ttf")
        write_font(good, "Abu Test Sans")
        with open(good, "rb") as fh:
            data = fh.read()
        # where the table directory lists the name table: tag, checksum, offset, length (4 bytes each)
        entry = next(at for at in range(12, 12 + 16 * struct.unpack(">H", data[4:6])[0], 16) if data[at:at + 4] == b"name")

        def with_name_entry(offset=None, length=None, tag=None):
            changed = bytearray(data)
            if tag is not None:
                changed[entry:entry + 4] = tag
            if offset is not None:
                changed[entry + 8:entry + 12] = struct.pack(">L", offset)
            if length is not None:
                changed[entry + 12:entry + 16] = struct.pack(">L", length)
            return bytes(changed)

        damaged = {
            # the file cannot be opened as a font
            "cut-short.ttf": data[:11],                                              # TTLibError
            "not-a-font.ttf": b"this is a text file with a font's name",            # TTLibError
            "empty.otf": b"",                                                        # TTLibError
            "collection-cut-short.ttc": b"ttcf" + struct.pack(">LL", 0x00010000, 3) + b"\0" * 4,          # struct.error
            "collection-of-another-version.ttc": b"ttcf" + struct.pack(">LLL", 0x00050000, 1, 12) + data,  # AssertionError
            "collection-with-an-impossible-count.ttc": b"ttcf" + struct.pack(">LL", 0x00010000, 0x1000) + data[:40],  # struct.error
            # the file opens and its name table cannot be read
            "name-table-past-the-end.ttf": with_name_entry(offset=len(data) + 1000),  # AssertionError
            "name-table-cut-short.ttf": with_name_entry(length=2),                   # struct.error
            "no-name-table.ttf": with_name_entry(tag=b"nbme"),                       # KeyError
        }
        for name, content in damaged.items():
            with open(self.p(name), "wb") as fh:
                fh.write(content)
        # name records whose bytes are not text in the encoding they declare: a family name and a style name
        from fontTools.ttLib import TTFont
        from fontTools.ttLib.tables._n_a_m_e import NameRecord
        odd = TTFont(good)
        for name_id in (1, 2):
            record = NameRecord()
            record.nameID, record.platformID, record.platEncID, record.langID = name_id, 3, 1, 0x409
            record.string = b"\xd8\x00\x00"          # an unpaired UTF-16 surrogate and a stray byte
            odd["name"].names.append(record)
        odd.save(self.p("odd-name-record.ttf"))
        odd.close()
        if hasattr(os, "symlink") and sys.platform != "win32":
            os.symlink(self.p("gone.ttf"), self.p("link-to-nothing.ttf"))

        for path in COPIES:
            with self.subTest(copy=os.path.relpath(path, ROOT)):
                module = load(path)
                self.assertIn((module._norm("Abu Test Sans"), 0, 0), module._names_in(good))
                for name in damaged:
                    self.assertEqual(module._names_in(self.p(name)), [], name)
                # the readable records of a font with one unreadable record are kept
                self.assertIn((module._norm("Abu Test Sans"), 0, 0), module._names_in(self.p("odd-name-record.ttf")))
                if os.path.islink(self.p("link-to-nothing.ttf")):
                    self.assertEqual(module._names_in(self.p("link-to-nothing.ttf")), [])
                with mock.patch.object(module, "_font_dirs", lambda: [self.dir]), \
                        mock.patch.object(tempfile, "tempdir", tempfile.mkdtemp(dir=self.dir)):
                    self.assertEqual(module.font_file("Abu Test Sans"), (good, 0))
                    self.assertTrue(module.has_font("abutestsans"))
                    self.assertFalse(module.has_font("SimSun"))

    def test_reportlab_uses_its_built_in_font_when_it_cannot_read_the_installed_one(self):
        # reportlab reads TrueType outlines only. A Chinese font with PostScript (CFF) outlines, such as Noto Sans
        # CJK SC on Linux, makes it raise TTFError; the PDF then uses reportlab's built-in STSong-Light.
        if not COPIES:
            self.skipTest("no office skill with scripts/office_env.py in this checkout")
        write_font(self.p("NotoSansCJKsc-Regular.otf"), "Noto Sans CJK SC", postscript=True)
        for path in COPIES:
            with self.subTest(copy=os.path.relpath(path, ROOT)):
                module = load(path)
                with mock.patch.object(module, "_font_dirs", lambda: [self.dir]), \
                        mock.patch.object(tempfile, "tempdir", tempfile.mkdtemp(dir=self.dir)):
                    self.assertEqual(module.pick_font("sans"), "Noto Sans CJK SC")
                    self.assertEqual(module.register_reportlab_cjk(), "STSong-Light")

    def test_an_error_that_is_not_about_the_font_file_is_raised(self):
        if not COPIES:
            self.skipTest("no office skill with scripts/office_env.py in this checkout")
        from fontTools import ttLib
        from fontTools.ttLib.tables._n_a_m_e import NameRecord
        good = self.p("AbuTestSans-Regular.ttf")
        write_font(good, "Abu Test Sans")

        class CodeError(Exception):
            pass

        def fails(*args, **kwargs):
            raise CodeError("not a damaged font")

        for path in COPIES:
            with self.subTest(copy=os.path.relpath(path, ROOT)):
                module = load(path)
                with mock.patch.object(ttLib, "TTFont", fails):                 # opening the file
                    self.assertRaises(CodeError, module._names_in, good)
                with mock.patch.object(ttLib.TTFont, "__getitem__", fails):     # reading the name table
                    self.assertRaises(CodeError, module._names_in, good)
                with mock.patch.object(NameRecord, "toUnicode", fails):         # decoding a name record
                    self.assertRaises(CodeError, module._names_in, good)


if __name__ == "__main__":
    unittest.main()
