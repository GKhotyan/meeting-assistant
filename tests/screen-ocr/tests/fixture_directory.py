import os
from pathlib import Path
from unittest import SkipTest


def fixture_directory():
    path = os.environ.get('JIRA_OCR_FIXTURES')
    if not path:
        raise SkipTest('Set JIRA_OCR_FIXTURES to the Meeting Analyzer Jira fixture directory.')
    return Path(path)
