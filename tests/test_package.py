"""Check the exact end-user ZIP layout, using only reviewed source files."""
from pathlib import Path
import re
import shutil
import subprocess
import json
import sys
import tempfile
import unittest
import zipfile


ROOT=Path(__file__).resolve().parents[1]
NAME='hermes-linked-work'


class PackageTest(unittest.TestCase):
    def test_large_asset_guard_precedes_provider_or_gateway_startup(self):
        # An unrelated mode must not quietly skip the expensive scenario and
        # report a misleading success. No Hermes checkout is needed to refuse.
        run=subprocess.run([shutil.which('node'),'tests/e2e/journey.mjs','--large-asset','--worker-only'],
            cwd=ROOT,env={},text=True,capture_output=True,timeout=10)
        self.assertNotEqual(run.returncode,0)
        self.assertIn('Use --large-asset only for the project journey',run.stderr)

    def build(self,root,dest):
        return subprocess.run([sys.executable,'-IB',str(root/'scripts/package.py'),str(dest)],
                              cwd=root,capture_output=True,text=True,timeout=40)

    def test_readme_screenshots_ship_in_both_archives(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / 'out'
            run = self.build(ROOT, out)
            self.assertEqual(run.returncode, 0, run.stderr)
            for suffix in ('source', 'preview'):
                with zipfile.ZipFile(next(out.glob(f'*-{suffix}.zip'))) as archive:
                    readme = archive.read(NAME + '/README.md').decode()
                    images = re.findall(r'!\[[^\]]*\]\(([^)]+)\)', readme)
                    self.assertTrue(images, 'README needs local screenshots')
                    for image in images:
                        self.assertRegex(image, r'^docs/screens/[a-z-]+\.png$')
                        content = archive.read(NAME + '/' + image)
                        self.assertTrue(content.startswith(b'\x89PNG\r\n\x1a\n'))
                        self.assertEqual(content, (ROOT / image).read_bytes())

    def test_electron_and_gateway_fixtures_only_consume_the_matching_preview(self):
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp).resolve();out=base/'out'
            run=self.build(ROOT,out);self.assertEqual(run.returncode,0,run.stderr)
            with zipfile.ZipFile(next(out.glob('*-preview.zip'))) as archive:
                names=sorted(n.split('/',1)[1] for n in archive.namelist())
                archive.extractall(base)
            tree=base/NAME
            def check():
                return subprocess.run([sys.executable,'-IB',str(ROOT/'scripts/package.py'),'--check-runtime',str(tree)],
                                      cwd=base,capture_output=True,text=True,timeout=30)
            (tree/'stray.py').write_text('must not ship')
            verified=check();self.assertEqual(verified.returncode,0,verified.stderr)
            self.assertEqual(json.loads(verified.stdout),names)
            (tree/'flow.py').write_text('different checkout')
            failed=check();self.assertNotEqual(failed.returncode,0);self.assertIn('Runtime mismatch: flow.py',failed.stderr)
            self.assertEqual(failed.stdout,'')

    def test_package_from_clean_extraction_is_identical_and_does_not_pick_up_extra_files(self):
        self.assertTrue((ROOT/'scripts/package.py').is_file(),'No reproducible packaging entry point')
        with tempfile.TemporaryDirectory() as tmp:
            base=Path(tmp).resolve();first=base/'first';second=base/'second'
            run=self.build(ROOT,first)
            self.assertEqual(run.returncode,0,run.stderr)
            release,=first.glob('*-preview.zip');source,=first.glob('*-source.zip')
            with zipfile.ZipFile(release) as archive,zipfile.ZipFile(source) as full:
                self.assertIsNone(full.testzip());self.assertIsNone(archive.testzip())
                for name in full.namelist():
                    self.assertTrue(name.startswith(NAME+'/'));self.assertNotIn('..',Path(name).parts)
                for name in archive.namelist():self.assertEqual(archive.read(name),full.read(name))
                self.assertFalse(any('/tests/' in n or '/e2e/' in n or '/src/' in n for n in archive.namelist()))
                for name in ('plugin.yaml','__init__.py','plugin.js','skills/linked-work/SKILL.md','GUIDE.md'):
                    self.assertIn(NAME+'/'+name,archive.namelist())
                self.assertIn(NAME+'/tests/e2e/README.md',full.namelist())
                self.assertIn(NAME+'/tests/test_package.py',full.namelist())
                full.extractall(base)
            tree=base/NAME
            for name in ('notes.py','gateway.log','src/private.mjs','tests/fixture.env','skills/unrelated.txt'):
                (tree/name).write_text('must not ship')
            run=self.build(tree,second)
            self.assertEqual(run.returncode,0,run.stderr)
            for path in (release,source):self.assertEqual((second/path.name).read_bytes(),path.read_bytes())
            self.assertNotEqual(self.build(tree,second).returncode,0,'must not overwrite a prior build')
            (tree/'plugin.js').write_text('outdated')
            self.assertNotEqual(self.build(tree,base/'stale').returncode,0)
            shutil.copyfile(ROOT/'plugin.js',tree/'plugin.js')
            (tree/'locations.py').unlink();(tree/'locations.py').symlink_to(ROOT/'locations.py')
            self.assertNotEqual(self.build(tree,base/'linked').returncode,0)
