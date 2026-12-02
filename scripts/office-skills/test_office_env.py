"""Tests for office_env.py, the font helper every office skill carries a copy of: where it looks for fonts, and its cache.

Run by scripts/officeSkills.test.ts. Needs only the standard library, so it runs with any Python 3
(the bundled runtime or the system one) and on every machine: the macOS branch of the scan is
reached by setting sys.platform to "darwin" and pointing the home folder at a made-up one.

Why it exists: macOS protects the data of other apps. A process that opens another app's group
container (~/Library/Group Containers/<id>) is held until the user answers a system prompt, so a
font scan that walks Microsoft Office's container hangs every script that asks for a font.
"""
import glob
import importlib.util
import os
import sys
import tempfile
import unittest
from unittest import mock

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "builtin-skills"))
COPIES = sorted(glob.glob(os.path.join(ROOT, "*", "scripts", "office_env.py")))

# Every path the code under test hands to the file system while `_recording` is on.
_touched = []
_recording = False


def _note(value):
    if _recording and isinstance(value, (str, bytes, os.PathLike)):
        _touched.append(os.fsdecode(value))


def _audit(event, args):
    # os.walk, os.listdir, glob and open all end in one of these events, whoever calls them
    if event in ("os.scandir", "os.listdir", "open") and args:
        _note(args[0])


sys.addaudithook(_audit)


def _load(path):
    spec = importlib.util.spec_from_file_location("office_env_under_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class MacFontScan(unittest.TestCase):
    """The scan on a Mac whose user has Microsoft Office's group container."""

    def setUp(self):
        self._tmp = tempfile.TemporaryDirectory()
        self.home = os.path.join(self._tmp.name, "home")
        self.user_fonts = os.path.join(self.home, "Library", "Fonts")
        self.office_container = os.path.join(self.home, "Library", "Group Containers", "UBF8T346G9.Office")
        for folder in (self.user_fonts, os.path.join(self.office_container, "FontCache", "4", "CloudFonts")):
            os.makedirs(folder)
            open(os.path.join(folder, "note.txt"), "w").close()

    def tearDown(self):
        self._tmp.cleanup()

    def scan(self, module, before=None):
        """Run the public font lookup as on macOS; returns (font folders, every path handed to the file system).
        `before(temp folder)` prepares the temp folder the font cache goes to."""
        global _recording
        real_stat, real_lstat = os.stat, os.lstat

        def stat(path, *args, **kwargs):
            _note(path)
            return real_stat(path, *args, **kwargs)

        def lstat(path, *args, **kwargs):
            _note(path)
            return real_lstat(path, *args, **kwargs)

        del _touched[:]
        with mock.patch.object(sys, "platform", "darwin"), \
                mock.patch.dict(os.environ, {"HOME": self.home, "USERPROFILE": self.home}), \
                mock.patch.object(tempfile, "tempdir", tempfile.mkdtemp(dir=self._tmp.name)), \
                mock.patch.object(os, "stat", stat), mock.patch.object(os, "lstat", lstat), \
                mock.patch.object(module, "_names_in", lambda path: []):   # no font file is parsed: fontTools is not needed
            if before:
                before(tempfile.tempdir)
            _recording = True
            try:
                dirs = module._font_dirs()
                module.has_font("SimSun")        # what check_docx.py, check_pptx.py and setup_matplotlib_cjk() call
                module.pick_font("sans")
            finally:
                _recording = False
        return dirs, list(_touched)

    def test_never_touches_another_apps_group_container(self):
        if not COPIES:
            self.skipTest("no office skill with scripts/office_env.py in this checkout")
        for path in COPIES:
            with self.subTest(copy=os.path.relpath(path, ROOT)):
                dirs, touched = self.scan(_load(path))
                # the macOS branch ran against the made-up home, and the recorder sees the scan
                self.assertIn(self.user_fonts, dirs)
                self.assertIn(self.user_fonts, touched)
                self.assertEqual([d for d in dirs if "Group Containers" in d], [])
                self.assertEqual([p for p in touched if "Group Containers" in p], [])

    def test_a_damaged_cache_is_rebuilt_and_an_unwritable_temp_folder_is_reported(self):
        if not COPIES:
            self.skipTest("no office skill with scripts/office_env.py in this checkout")

        def damaged_cache(tmp):
            os.makedirs(os.path.join(tmp, "abu-work"))
            with open(os.path.join(tmp, "abu-work", "office-fonts-cache.json"), "w") as fh:
                fh.write("{ not json")

        def blocked_cache_folder(tmp):
            open(os.path.join(tmp, "abu-work"), "w").close()     # a file where the cache folder should be

        for path in COPIES:
            with self.subTest(copy=os.path.relpath(path, ROOT)):
                dirs, _ = self.scan(_load(path), before=damaged_cache)
                self.assertIn(self.user_fonts, dirs)
                with self.assertRaises(OSError):
                    self.scan(_load(path), before=blocked_cache_folder)


if __name__ == "__main__":
    unittest.main()
