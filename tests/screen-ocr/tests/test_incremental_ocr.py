import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
from jira_ocr.incremental_ocr import IncrementalOCR


class IncrementalOCRTests(unittest.TestCase):
    def test_incremental_cache_changed_frame_and_final_report(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)/'recording';directory.mkdir()
            cache = Path(root)/'cache'
            first = self.frame(directory, 1000)
            ocr = IncrementalOCR(cache, 'eng')
            result = {'issueKey': 'ABC-1', 'score': 1, 'candidates': []}
            with patch('jira_ocr.incremental_ocr.recognize_image', return_value=result) as call:
                partial = ocr.process(directory)
                self.assertFalse(partial['_incremental']['final'])
                self.assertEqual(call.call_count, 1)
                ocr.process(directory)
                self.assertEqual(call.call_count, 1)
                self.frame(directory, 2000)
                complete = IncrementalOCR(cache, 'eng').process(directory, final=True)
                self.assertTrue(complete['_incremental']['final'])
                self.assertEqual(complete['issueKeys'], ['ABC-1'])
                self.assertEqual(len(complete['frames']), 2)
                self.assertEqual(call.call_count, 2)
                first.write_bytes(b'changed-frame')
                ocr.process(directory, final=True)
                self.assertEqual(call.call_count, 3)

    def frame(self, directory, timestamp):
        image = directory/f'screenshot-000001-{timestamp}.jpg';image.write_bytes(b'image')
        image.with_name(image.name+'.json').write_text(json.dumps({'screenshot': image.name, 'capturedAtMs': timestamp, 'audioOffsetMs': timestamp}))
        return image

    def test_partial_sidecar_missing_manifest_and_empty_final(self):
        with tempfile.TemporaryDirectory() as root:
            directory = Path(root)/'recording';directory.mkdir()
            ocr = IncrementalOCR(Path(root)/'cache', 'eng')
            self.assertTrue(ocr.process(directory, final=True)['_incremental']['final'])
            image = self.frame(directory, 1000)
            image.with_name(image.name+'.json').write_text('{')
            with patch('jira_ocr.incremental_ocr.recognize_image') as call:
                report = ocr.process(directory, final=True)
                self.assertFalse(report['_incremental']['final'])
                call.assert_not_called()
                self.assertFalse(ocr.process(directory, final=True, manifest=[{'kind':'screenshot','status':'ready','name':'missing.jpg'}])['_incremental']['final'])

    def test_final_manifest_partial_screenshot_is_not_processed(self):
        with tempfile.TemporaryDirectory() as root:
            directory=Path(root)/'recording';directory.mkdir();image=self.frame(directory,1000)
            ocr=IncrementalOCR(Path(root)/'cache','eng')
            with patch('jira_ocr.incremental_ocr.recognize_image',return_value={'issueKey':None}) as call:
                report=ocr.process(directory,final=True,manifest=[{'kind':'screenshot','status':'partial','name':image.name}])
                self.assertFalse(report['_incremental']['final']);call.assert_not_called()
