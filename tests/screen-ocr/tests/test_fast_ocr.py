from tests.fixture_directory import fixture_directory
import unittest
from unittest.mock import patch
from pathlib import Path
import tempfile
from dataclasses import replace
import io
import os
import subprocess
import shutil

from tests.test_recognition import line


class FastHeaderTests(unittest.TestCase):
    def classify(self, words, prefixes=()):
        from jira_ocr.recognition import classify_header
        return classify_header(words, 1400, 1000, prefixes)

    def words(self, header='ABC-123', url='ABC-123', confidence=95):
        return (line('https://jira.test/browse/'+url, 150, 50, 1, confidence)
                + line(header, 300, 170, 2))

    def test_match_needs_no_fields(self):
        self.assertEqual(self.classify(self.words())['issueKey'], 'ABC-123')

    def test_url_only_mismatch_low_confidence_and_prefix_abstain(self):
        for words, prefixes in [
            (self.words()[:1], ()),
            (self.words(header='ABC-999'), ()),
            (self.words(confidence=30), ()),
            (self.words(), ('OTHER',)),
            (self.words(header='relates to ABC-123'), ()),
            (self.words()+line('XYZ-456', 700, 190, 3), ()),
            (self.words()+line('jira.test/browse/XYZ-456', 650, 60, 4), ()),
            (self.words()+line('jira.test/browse/XYZ-456', 650, 60, 4, 30), ()),
            (line('jira.test/browse/ABC-123', 150, 50, 1)+line('ABC-123', 300, 170, 2, 20), ()),
            (line('jira.test/browse/ABC-123', 150, 400, 1)+line('ABC-123', 300, 170, 2), ()),
            (line('jira.test/browse/ABC-123', 150, 50, 1)+line('ABC-123', 300, 700, 2), ()),
        ]:
            with self.subTest(words=words, prefixes=prefixes):
                self.assertIsNone(self.classify(words, prefixes))

    def test_parent_breadcrumb_and_selected_issue(self):
        self.assertEqual(self.classify(self.words(header='ABC-12 / ABC-123'))['issueKey'], 'ABC-123')
        words = line('jira.test/board?selectedIssue=ABC-123', 150, 50, 1)+line('ABC - 123', 300, 170, 2)
        self.assertEqual(self.classify(words)['issueKey'], 'ABC-123')

    def test_zoom_browser_panels_shift_address_bar_below_eight_percent(self):
        # Coordinates from screenshot-000083-1793352107695.jpg (1582x1028).
        from jira_ocr.recognition import classify_header
        words = (line('detmir.atlassian.net/board?selectedIssue=MC-4206', 174, 128, 1, 71)
                 + line('MC-3018 / MC-4206', 295, 238, 2, 92))
        result = classify_header(words, 1582, 1028)
        self.assertIsNotNone(result)
        self.assertEqual(result['issueKey'], 'MC-4206')
        for header in ['', 'MC-9999', 'relates to MC-4206']:
            with self.subTest(header=header):
                self.assertIsNone(classify_header(words[:1] + line(header, 295, 238, 2), 1582, 1028))


class FastPipelineTests(unittest.TestCase):
    def test_split_board_url_and_unreadable_breadcrumb_are_reread_independently(self):
        from PIL import Image
        from jira_ocr.pipeline import recognize_image
        from jira_ocr.recognition import Word

        quick = [
            Word('https://jira.test/board?selectedissue=ABC-', 155, 55, 345, 13, 64, (1, 1, 1)),
            Word('1238issueViewVariant=modern', 503, 55, 180, 10, 20, (1, 1, 1)),
            Word('ABC.', 300, 180, 20, 7, 62, (2, 1, 1)),
            Word('|', 350, 181, 3, 8, 25, (3, 1, 1)),
            Word('@', 362, 179, 9, 10, 46, (3, 1, 1)),
            Word('aRN', 380, 180, 17, 7, 0, (3, 1, 1)),
        ]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'image.png'
            Image.new('RGB', (1400, 1000)).save(path)
            for url, header, prefixes, extra, expected in [
                ('ABC-123', 'ABC-123', (), [], 'ABC-123'),
                ('ABC-124', 'ABC-123', (), [], None),
                ('ABC-123', 'ABC-124', (), [], None),
                ('ABC-123', 'ABC-123', ('OTHER',), [], None),
                ('ABC-123', 'ABC-123', (), line('XYZ-456', 400, 180, 4), None),
                ('ABC-123', 'ABC-123', (), line('XYZ-456', 700, 180, 4), None),
            ]:
                with self.subTest(url=url, header=header, prefixes=prefixes, extra=extra):
                    doubled = [replace(w, x=w.x*2, y=w.y*2, width=w.width*2, height=w.height*2)
                               for w in quick+extra]

                    def read(source, language, psm, timeout):
                        if not isinstance(source, bytes):
                            return [], 1400, 1000
                        if psm == 11:
                            return doubled, 2800, 600
                        with Image.open(io.BytesIO(source)) as image:
                            width, height = image.size
                        if width < 500:
                            return line('='+url, 12, 12, 1), width, height
                        return line('ABC-900 / '+header, 12, 12, 1), width, height

                    with patch('jira_ocr.pipeline._ocr_image', side_effect=read):
                        result = recognize_image(path, prefixes=prefixes)
                    self.assertEqual(result['issueKey'], expected)
                    if expected:
                        self.assertEqual(result['ocrMode'], 'header_verified_url')

    @unittest.skipUnless(shutil.which('tesseract'), 'requires local Tesseract')
    def test_real_small_breadcrumb_and_url_are_recognized_together(self):
        from PIL import Image
        from jira_ocr.pipeline import recognize_image
        for key in ['HRM-1401', 'HRM-1164', 'HRM-1407', 'HRM-1405']:
            with self.subTest(key=key), tempfile.TemporaryDirectory() as directory:
                path = Path(directory)/'image.png'
                image = Image.new('RGB', (1826, 1028), 'white')
                with Image.open(fixture_directory()/f'screen-header-{key}.png') as strip:
                    image.paste(strip, (0, 0))
                image.save(path)
                result = recognize_image(path)
                self.assertEqual(result['issueKey'], key)
                self.assertEqual(result['classification'], 'open_issue')

    @unittest.skipUnless(shutil.which('tesseract'), 'requires local Tesseract')
    def test_small_breadcrumb_recovers_digits_and_parent_separator(self):
        from PIL import Image
        from jira_ocr.pipeline import _recover_small_breadcrumb
        from jira_ocr.recognition import Word, classify_header
        words = line('jira.test/board?selectedIssue=HRM-1401', 150, 40, 1, 95)
        words += [Word('HRM-1062', 538, 147, 38, 6, 84, (2, 1, 1)),
                  Word('{', 580, 147, 3, 7, 24, (2, 1, 1)),
                  Word('2', 589, 146, 10, 8, 44, (2, 1, 1)),
                  Word('HRM-1407', 602, 147, 37, 6, 29, (2, 1, 1))]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'image.png'
            image = Image.new('RGB', (1826, 1028), 'white')
            with Image.open(fixture_directory()/'header-HRM-1401.png') as header:
                image.paste(header, (520, 138))
            image.save(path)
            recovered = _recover_small_breadcrumb(path, words, 1826, 1028, 'eng', 60)
            self.assertIsNotNone(recovered)
            self.assertEqual(classify_header(recovered, 1826, 1028)['issueKey'], 'HRM-1401')
            # Independent pixel reads can correct even a confident OCR typo.
            confident = words[:-1]+[replace(words[-1], confidence=90)]
            self.assertIsNotNone(_recover_small_breadcrumb(path, confident, 1826, 1028, 'eng', 60))
            # Other candidates, linked issues and a different URL remain rejected.
            variants = [[replace(words[0], text='jira.test/browse/HRM-9999')]+words[1:],
                        words+line('XYZ-456', 800, 170, 3),
                        words[:1]+line('relates to HRM-1407', 538, 147, 2, 29),
                        words[1:]]
            for variant in variants:
                with self.subTest(words=variant):
                    self.assertIsNone(_recover_small_breadcrumb(path, variant, 1826, 1028, 'eng', 60))

    @unittest.skipUnless(shutil.which('tesseract'), 'requires local Tesseract')
    def test_local_header_reread_isolates_key_from_adjacent_icons(self):
        from PIL import Image
        from jira_ocr.pipeline import _recover_header_words
        from jira_ocr.recognition import Word, classify_header
        words = line('jira.test/board?selectedIssue=MC-4203', 174, 128, 1, 95)
        words += [Word('MC-4203', 483, 238, 44, 7, 44, (2, 1, 1))]
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'image.png'
            image = Image.new('RGB', (1582, 1028), 'white')
            with Image.open(fixture_directory()/'header-MC-4203.png') as header:
                image.paste(header, (0, 232))
            image.save(path)
            recovered = _recover_header_words(path, words, 1582, 1028, 'eng', 60)
        result = classify_header(recovered, 1582, 1028)
        self.assertIsNotNone(result)
        self.assertEqual(result['issueKey'], 'MC-4203')
        self.assertLess(abs(result['candidates'][0]['x'] - 483), 5)

    @unittest.skipUnless(shutil.which('tesseract'), 'requires local Tesseract')
    def test_local_url_crop_preserves_wide_key_glyphs(self):
        from PIL import Image
        from jira_ocr.pipeline import _verify_header_url
        from jira_ocr.recognition import Word
        url = 'detmir.atlassian.net/jira/software/projects/MC/boards/1687filter=&groupBy=custom&selectedissue=MC-3823'
        words = [Word(url, 174, 128, 747, 15, 49, (1, 1, 1))] + line('MC-3823', 388, 238, 2, 90)
        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)/'image.png'
            image = Image.new('RGB', (1582, 1028), 'white')
            with Image.open(fixture_directory()/'url-tail-MC-3823.png') as tail:
                image.paste(tail, (780, 122))
            image.save(path)
            result = _verify_header_url(path, words, 1582, 1028, (), 'eng', 60)
        self.assertIsNotNone(result)
        self.assertEqual(result['issueKey'], 'MC-3823')

    def test_local_url_read_confirms_low_confidence_long_address(self):
        from PIL import Image
        from jira_ocr.pipeline import recognize_image
        quick = line('jira.test/board?selectedIssue=ABC-123', 150, 50, 1, 30)+line('ABC-123', 300, 170, 2, 90)
        doubled = [replace(w, x=w.x*2, y=w.y*2, width=w.width*2, height=w.height*2) for w in quick]
        with tempfile.TemporaryDirectory() as d:
            path = Path(d)/'image.png'
            Image.new('RGB', (1400, 1000)).save(path)
            with patch('jira_ocr.pipeline._ocr_image', side_effect=[(doubled, 2800, 600), (line('dissue=ABC-123', 10, 10, 1, 95), 250, 80)]):
                result = recognize_image(path)
            self.assertEqual(result['issueKey'], 'ABC-123')
            self.assertEqual(result['ocrMode'], 'header_verified_url')
            self.assertIn('localized_url_key', result['candidates'][0]['evidence'])

    def test_icon_merged_low_confidence_breadcrumb_is_reread(self):
        from PIL import Image
        from jira_ocr.pipeline import recognize_image
        quick = line('jira.test/board?selectedIssue=ABC-123', 150, 50, 1, 30)+line('@ABC-123', 300, 170, 2, 28)
        doubled = [replace(w, x=w.x*2, y=w.y*2, width=w.width*2, height=w.height*2) for w in quick]
        recovered = [replace(w,x=(w.x-297)*4,y=(w.y-164)*4,width=w.width*4,height=w.height*4) for w in line('ABC-123', 310, 170, 1, 85)]
        with tempfile.TemporaryDirectory() as d:
            path = Path(d)/'image.png'
            Image.new('RGB', (1400, 1000)).save(path)
            with patch('jira_ocr.pipeline._ocr_image', side_effect=[(doubled,2800,600),(recovered,5600,128),(line('ABC-123',10,10,1,95),200,80)]):
                result = recognize_image(path)
            self.assertEqual(result['issueKey'], 'ABC-123')
            self.assertIn('localized_header_key', result['candidates'][0]['evidence'])
            self.assertEqual(result['candidates'][0]['x'], 310)

    def test_header_recovery_does_not_erase_competing_keys_or_link_context(self):
        from PIL import Image
        from jira_ocr.pipeline import recognize_image
        from tests.test_recognition import card
        for header in [line('@ABC-123',300,170,2,28)+line('XYZ-456',700,170,3), line('relates to @ABC-123',300,170,2,28)]:
            with self.subTest(header=header), tempfile.TemporaryDirectory() as d:
                path = Path(d)/'image.png'
                Image.new('RGB',(1400,1000)).save(path)
                quick = line('jira.test/board?selectedIssue=ABC-123',150,50,1,30)+header
                doubled = [replace(w,x=w.x*2,y=w.y*2,width=w.width*2,height=w.height*2) for w in quick]
                with patch('jira_ocr.pipeline._ocr_image',side_effect=[(doubled,2800,600),(card(),1400,1000)]):
                    result = recognize_image(path)
                self.assertEqual(result['ocrMode'],'full_fallback')

    def test_local_url_disagreement_keeps_full_fallback(self):
        from PIL import Image
        from jira_ocr.pipeline import recognize_image
        from tests.test_recognition import card
        quick = line('jira.test/board?selectedIssue=ABC-123', 150, 50, 1, 30)+line('ABC-123', 300, 170, 2, 90)
        doubled = [replace(w, x=w.x*2, y=w.y*2, width=w.width*2, height=w.height*2) for w in quick]
        with tempfile.TemporaryDirectory() as d:
            path = Path(d)/'image.png'
            Image.new('RGB', (1400, 1000)).save(path)
            disagreement = (line('ABC-999', 10, 10, 1, 95), 250, 80)
            def read(source, language, psm, timeout):
                if not isinstance(source, bytes):
                    return card(), 1400, 1000
                return (doubled, 2800, 600) if psm == 11 else disagreement
            with patch('jira_ocr.pipeline._ocr_image', side_effect=read):
                result = recognize_image(path)
            self.assertEqual(result['ocrMode'], 'full_fallback')

    def test_tesseract_limits_default_threads_and_honors_override(self):
        from jira_ocr.pipeline import _ocr_image
        tsv = (b'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n'
               b'1\t1\t0\t0\t0\t0\t0\t0\t1400\t1000\t-1\t\n')
        for configured, expected in [({}, '1'), ({'OMP_THREAD_LIMIT': '3'}, '3')]:
            with self.subTest(configured=configured), patch.dict(os.environ, configured, clear=True):
                with patch('jira_ocr.pipeline.subprocess.run', return_value=subprocess.CompletedProcess([], 0, tsv, b'')) as run:
                    _ocr_image('/unused/image.png', 'eng+rus', 11, 60)
                self.assertEqual(run.call_args.kwargs['env']['OMP_THREAD_LIMIT'], expected)

    def test_crop_match_skips_full_and_keeps_original_dimensions(self):
        from PIL import Image
        from jira_ocr.pipeline import recognize_image
        words = line('jira.test/browse/ABC-123', 150, 50, 1)+line('ABC-123', 300, 170, 2)
        with tempfile.TemporaryDirectory() as d:
            path = Path(d)/'image.png'
            Image.new('RGB', (1400, 1000)).save(path)
            def read_crop(source, language, psm, timeout):
                self.assertEqual(Image.open(io.BytesIO(source)).size, (2800, 600))
                self.assertEqual(language, 'eng')
                return ([replace(w, x=w.x*2, y=w.y*2, width=w.width*2, height=w.height*2) for w in words], 2800, 600)
            with patch('jira_ocr.pipeline._ocr_image', side_effect=read_crop) as ocr:
                result = recognize_image(path)
            self.assertEqual(ocr.call_count, 1)
            self.assertEqual(result['issueKey'], 'ABC-123')
            self.assertEqual(result['ocrMode'], 'header')
            self.assertEqual(result['imageHeight'], 1000)
            self.assertEqual(result['candidates'][0]['y'], 170)

    def test_uncertain_crop_falls_back_and_full_only_skips_crop(self):
        from PIL import Image
        from jira_ocr.pipeline import recognize_image
        from tests.test_recognition import card
        with tempfile.TemporaryDirectory() as d:
            path = Path(d)/'image.png'
            Image.new('RGB', (1400, 1000)).save(path)
            with patch('jira_ocr.pipeline._ocr_image', side_effect=[([], 1400, 300), (card(), 1400, 1000)]) as ocr:
                result = recognize_image(path)
            self.assertEqual(ocr.call_count, 2)
            self.assertEqual(result['issueKey'], 'ABC-123')
            self.assertEqual(result['ocrMode'], 'full_fallback')
            with patch('jira_ocr.pipeline._ocr_image', return_value=(card(), 1400, 1000)) as ocr:
                result = recognize_image(path, fast=False)
            self.assertEqual(ocr.call_count, 1)
            self.assertEqual(result['ocrMode'], 'full')

    def test_crop_failure_preserves_full_pass(self):
        from jira_ocr.pipeline import recognize_image
        from tests.test_recognition import card
        with patch('jira_ocr.pipeline.Image.open', side_effect=OSError('unsupported image')):
            with patch('jira_ocr.pipeline._ocr_image', return_value=(card(), 1400, 1000)) as ocr:
                result = recognize_image('/unused/image.jpg')
        self.assertEqual(ocr.call_count, 1)
        self.assertEqual(result['issueKey'], 'ABC-123')
        self.assertEqual(result['ocrMode'], 'full_fallback')

    def test_crop_ocr_failure_preserves_full_pass(self):
        from PIL import Image
        from jira_ocr.pipeline import recognize_image
        from tests.test_recognition import card
        with tempfile.TemporaryDirectory() as d:
            path = Path(d)/'image.png'
            Image.new('RGB', (1400, 1000)).save(path)
            with patch('jira_ocr.pipeline._ocr_image', side_effect=[RuntimeError('quick OCR failed'), (card(), 1400, 1000)]) as ocr:
                result = recognize_image(path)
        self.assertEqual(ocr.call_count, 2)
        self.assertEqual(result['issueKey'], 'ABC-123')
