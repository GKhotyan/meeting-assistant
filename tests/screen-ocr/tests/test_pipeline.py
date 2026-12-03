import json
from pathlib import Path
import tempfile
import unittest
from jira_ocr.pipeline import load_frames, build_intervals


def frame(t, key, offset=None):
    return {'capturedAtMs': t, 'audioOffsetMs': offset, 'screenshot': f'{t}.jpg', 'issueKey': key, 'score': 0.9}


class InputTests(unittest.TestCase):
    def test_sidecar_precedes_filename_and_preserves_audio(self):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d)/'screenshot-000000-1000.jpg'
            p.touch()
            p.with_name(p.name+'.json').write_text(json.dumps({'screenshot': p.name, 'capturedAtMs': 2000, 'audioOffsetMs': 500}))
            f = load_frames(Path(d))[0]
            self.assertEqual((f['capturedAtMs'], f['audioOffsetMs']), (2000, 500))

    def test_legacy_sorted_and_warned(self):
        with tempfile.TemporaryDirectory() as d:
            for n, t in [(0, 2000), (1, 1000)]:
                (Path(d)/f'screenshot-{n:06}-{t}.jpg').touch()
            result = load_frames(Path(d))
            self.assertEqual([f['capturedAtMs'] for f in result], [1000, 2000])
            self.assertTrue(result[0]['warnings'])

    def test_invalid_metadata_fails(self):
        for metadata in [{'capturedAtMs': True}, {'capturedAtMs': 'bad'}, {'capturedAtMs': 1, 'screenshot': '../other.jpg'}, {'capturedAtMs': 1, 'audioOffsetMs': -5}]:
            with self.subTest(metadata=metadata), tempfile.TemporaryDirectory() as d:
                p = Path(d)/'screenshot-000000-1000.jpg'
                p.touch()
                p.with_name(p.name+'.json').write_text(json.dumps(metadata))
                with self.assertRaises(ValueError):
                    load_frames(Path(d))

    def test_screenshot_symlink_cannot_read_another_recording(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            recording = root/'recording'
            recording.mkdir()
            outside = root/'outside.jpg'
            outside.touch()
            (recording/'screenshot-000000-1000.jpg').symlink_to(outside)
            with self.assertRaises(ValueError):
                load_frames(recording)

    def test_sidecar_symlink_cannot_read_another_recording(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            recording = root/'recording'
            recording.mkdir()
            image = recording/'screenshot-000000-1000.jpg'
            image.touch()
            outside = root/'outside.json'
            outside.write_text('{"capturedAtMs":1000}')
            image.with_name(image.name+'.json').symlink_to(outside)
            with self.assertRaises(ValueError):
                load_frames(recording)

    def test_empty_input_fails(self):
        with tempfile.TemporaryDirectory() as d:
            with self.assertRaises(ValueError):
                load_frames(Path(d))


class IntervalTests(unittest.TestCase):
    def test_switch_end_estimate_and_observed_bounds(self):
        result = build_intervals([frame(1000, 'ABC-1', 0), frame(6000, 'ABC-1', 5000), frame(11000, 'ABC-2', 10000)])
        a, b = result
        self.assertEqual((a['issueKey'], a['startMs'], a['lastSeenMs'], a['endMs']), ('ABC-1', 1000, 6000, 11000))
        self.assertEqual(a['audio'], {'startMs': 0, 'lastSeenMs': 5000, 'endMs': 10000})
        self.assertEqual((b['endMs'], b['endReason']), (11000, 'end_of_input'))

    def test_unknown_frame_splits_repeated_visit(self):
        result = build_intervals([frame(1000, 'ABC-1'), frame(6000, None), frame(11000, 'ABC-1')])
        self.assertEqual(len(result), 2)
        self.assertEqual(result[0]['endReason'], 'unknown_frame')
        self.assertIsNone(result[0]['audio'])

    def test_long_gap_does_not_invent_duration(self):
        result = build_intervals([frame(1000, 'ABC-1'), frame(60000, 'ABC-1')])
        self.assertEqual(len(result), 2)
        self.assertEqual((result[0]['endMs'], result[0]['endReason']), (1000, 'sampling_gap'))

    def test_no_issues_returns_empty(self):
        self.assertEqual(build_intervals([frame(1000, None)]), [])
