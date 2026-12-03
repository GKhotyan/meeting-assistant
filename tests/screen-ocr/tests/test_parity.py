"""Check the application runner against the same source frames and sidecars."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from PIL import Image
from tests.fixture_directory import fixture_directory


class AnalyzerParityTests(unittest.TestCase):
    def test_issue_keys_and_intervals_match(self):
        checkout = os.environ.get('MEETING_ANALYZER_SOURCE')
        if not checkout:
            self.skipTest('Set MEETING_ANALYZER_SOURCE to the source checkout.')
        fixtures = fixture_directory()
        with tempfile.TemporaryDirectory() as directory:
            for index, key in enumerate(['HRM-1401', 'HRM-1401', 'HRM-1164', None, 'HRM-1405']):
                frame = Image.new('RGB', (1826, 1028), 'white')
                if key:
                    with Image.open(fixtures / f'screen-header-{key}.png') as strip:
                        frame.paste(strip, (0, 0))
                name = f'frame-{index}.png'
                frame.save(Path(directory) / name)
                offset = [0, 5000, 10000, 15000, 35000][index]
                (Path(directory) / (name + '.json')).write_text(json.dumps({
                    'screenshot': name, 'capturedAtMs': 100000 + offset, 'audioOffsetMs': offset,
                }))
            reference = json.loads(subprocess.check_output([
                sys.executable, '-B', '-c',
                'import json,sys; from meeting_analyzer.pipeline import analyze; print(json.dumps(analyze(sys.argv[1])))',
                directory,
            ], cwd=checkout, text=True))
            migrated = json.loads(subprocess.check_output(
                [sys.executable, '-B', '-m', 'jira_ocr', directory], text=True,
            ))
        self.assertEqual(migrated['issueKeys'], ['HRM-1164', 'HRM-1401', 'HRM-1405'])
        self.assertEqual(migrated['issueKeys'], reference['issueKeys'])
        self.assertEqual(migrated['intervals'], reference['intervals'])
