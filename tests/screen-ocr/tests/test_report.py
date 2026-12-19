"""Exercise the CLI against synthetic screenshots and archived capture sidecars."""
import json
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

from PIL import Image

from tests.synthetic_frames import issue_frame


@unittest.skipUnless(shutil.which('tesseract'), 'requires local Tesseract')
class ReportTests(unittest.TestCase):
    def test_issue_keys_and_intervals_from_capture_sidecars(self):
        keys = ['DEMO-1401', 'DEMO-1401', 'DEMO-1164', None, 'DEMO-1405']
        offsets = [0, 5000, 10000, 15000, 35000]
        with tempfile.TemporaryDirectory() as directory:
            for index, (key, offset) in enumerate(zip(keys, offsets)):
                frame = issue_frame(key) if key else Image.new('RGB', (1826, 1028), 'white')
                name = f'frame-{index}.png'
                frame.save(Path(directory) / name)
                (Path(directory) / (name + '.json')).write_text(json.dumps({
                    'screenshot': name, 'capturedAtMs': 100000 + offset, 'audioOffsetMs': offset,
                }))
            report = json.loads(subprocess.check_output(
                [sys.executable, '-B', '-m', 'jira_ocr', directory], text=True,
            ))
        self.assertEqual(report['issueKeys'], ['DEMO-1164', 'DEMO-1401', 'DEMO-1405'])
        self.assertEqual(report['firstCaptureMs'], 100000)
        columns = ('issueKey', 'startMs', 'lastSeenMs', 'endMs', 'frameCount',
                   'startWindowMs', 'endWindowMs', 'endReason', 'endEstimated',
                   'observedSpanMs', 'estimatedSpanMs', 'screenshots', 'audio')
        self.assertEqual([tuple(interval[column] for column in columns) for interval in report['intervals']], [
            ('DEMO-1401', 100000, 105000, 110000, 2, None, [105000, 110000], 'issue_changed', True,
             5000, 10000, ['frame-0.png', 'frame-1.png'],
             {'startMs': 0, 'lastSeenMs': 5000, 'endMs': 10000}),
            ('DEMO-1164', 110000, 110000, 115000, 1, [105000, 110000], [110000, 115000], 'unknown_frame', True,
             0, 5000, ['frame-2.png'],
             {'startMs': 10000, 'lastSeenMs': 10000, 'endMs': 15000}),
            ('DEMO-1405', 135000, 135000, 135000, 1, None, None, 'end_of_input', False,
             0, 0, ['frame-4.png'],
             {'startMs': 35000, 'lastSeenMs': 35000, 'endMs': 35000}),
        ])
