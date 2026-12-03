"""Process a private staging directory supplied by the Screen OCR plugin."""
import json
import subprocess
import sys

from .pipeline import analyze


def main():
    if sys.argv[1:] == ['--check']:
        languages = subprocess.check_output(['tesseract', '--list-langs'], text=True, timeout=5).splitlines()
        return 0 if {'eng', 'rus'}.issubset(languages) else 1
    if len(sys.argv) != 2:
        return 2
    def progress(frame, total, _filename):
        print(f'progress {frame - 1}/{total}', file=sys.stderr, flush=True)

    report = analyze(sys.argv[1], progress=progress)
    total = len(report['frames'])
    print(f'progress {total}/{total}', file=sys.stderr, flush=True)
    result = {key: report[key] for key in ('issueKeys', 'intervals', 'timingNote')}
    result['firstCaptureMs'] = report['frames'][0]['capturedAtMs']
    print(json.dumps(result, allow_nan=False))
    return 0


if __name__ == '__main__':
    sys.exit(main())
