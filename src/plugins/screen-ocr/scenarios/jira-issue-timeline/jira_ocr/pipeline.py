"""Recording input, local OCR invocation, and visibility interval aggregation."""
from datetime import datetime, timezone
import json
import math
from pathlib import Path
import re
import subprocess
import io
import os
from time import perf_counter
from dataclasses import replace

from PIL import Image, ImageOps

from .recognition import classify, classify_header, parse_tsv, URL_KEY, KEY, LINK_CONTEXT, _lines, ADDRESS_BAR_BOTTOM


LEGACY = re.compile(r'^screenshot-\d+-(\d+)\.(?:jpg|jpeg|png)$', re.I)


def _number(value, label):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        raise ValueError(f'{label} must be a finite nonnegative number')
    return value


def load_frames(directory, names=None):
    directory = Path(directory).resolve()
    if not directory.is_dir():
        raise ValueError(f'Not a recording directory: {directory}')
    result = []
    for path in sorted(directory.iterdir()):
        if names is not None and path.name not in names:
            continue
        if not path.is_file() or path.suffix.lower() not in {'.jpg', '.jpeg', '.png'}:
            continue
        if path.resolve().parent != directory:
            raise ValueError(f'Screenshot is outside recording directory: {path.name}')
        sidecar = path.with_name(path.name+'.json')
        if sidecar.resolve().parent != directory:
            raise ValueError(f'Sidecar is outside recording directory: {sidecar.name}')
        warnings = []
        if sidecar.exists():
            try:
                metadata = json.loads(sidecar.read_text())
                if not isinstance(metadata, dict):
                    raise ValueError('sidecar must contain an object')
                if metadata.get('screenshot', path.name) != path.name:
                    raise ValueError('screenshot name does not match sidecar')
                captured = _number(metadata.get('capturedAtMs'), 'capturedAtMs')
                audio = metadata.get('audioOffsetMs')
                if audio is not None:
                    audio = _number(audio, 'audioOffsetMs')
                if metadata.get('audioStartedAtMs') is not None:
                    audio_start = _number(metadata['audioStartedAtMs'], 'audioStartedAtMs')
                    if audio is not None and abs(captured-audio_start-audio) > 1:
                        raise ValueError('audioOffsetMs disagrees with audioStartedAtMs')
                if metadata.get('capturedAt') is not None:
                    iso = datetime.fromisoformat(metadata['capturedAt'].replace('Z', '+00:00'))
                    if iso.tzinfo is None or abs(iso.timestamp()*1000-captured) > 1:
                        raise ValueError('capturedAt disagrees with capturedAtMs or lacks timezone')
            except (ValueError, TypeError, AttributeError) as exc:
                raise ValueError(f'Invalid metadata {sidecar.name}: {exc}') from exc
        else:
            match = LEGACY.fullmatch(path.name)
            if not match:
                raise ValueError(f'No sidecar or supported timestamp filename: {path.name}')
            captured, audio = int(match[1]), None
            warnings.append('missing_sidecar: timestamp from filename; audio offset unavailable')
        result.append({'screenshot': path.name, 'capturedAtMs': captured,
                       'audioOffsetMs': audio, 'warnings': warnings})
    result.sort(key=lambda f: (f['capturedAtMs'], f['screenshot']))
    if not result:
        raise ValueError(f'No screenshots found in {directory}')
    if any(a['capturedAtMs'] == b['capturedAtMs'] for a, b in zip(result, result[1:])):
        raise ValueError('Duplicate screenshot timestamps make ordering ambiguous')
    return result


def _ocr_image(source, language, psm, timeout):
    """Read an image path or encoded crop via stdin; no temporary files required."""
    encoded = isinstance(source, bytes)
    command = ['tesseract', 'stdin' if encoded else str(Path(source).resolve()),
               'stdout', '-l', language, '--psm', str(psm), 'tsv']
    environment = os.environ.copy()
    # OpenMP oversubscription can dominate small screenshot OCR in Docker.
    environment.setdefault('OMP_THREAD_LIMIT', '1')
    try:
        completed = subprocess.run(command, input=source if encoded else None,
                                   capture_output=True, timeout=timeout, env=environment)
    except FileNotFoundError as exc:
        raise RuntimeError('Tesseract not found; use the Docker image or install tesseract-ocr') from exc
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError('Tesseract timed out') from exc
    if completed.returncode:
        raise RuntimeError(f'Tesseract failed: {completed.stderr.decode(errors="replace").strip()}')
    return parse_tsv(completed.stdout.decode())


def _recover_header_words(path, words, width, height, language, timeout):
    """Isolate a weak breadcrumb from its icon without trusting the URL alone."""
    addresses = {m[1].upper() for w in words if height*.035 <= w.y < height*ADDRESS_BAR_BOTTOM for m in URL_KEY.finditer(w.text)}
    if len(addresses) != 1:
        return None
    key = next(iter(addresses))
    # A reread must not erase conflicting original evidence. Parent breadcrumb
    # keys are excluded only with the same explicit slash rule as classify_header.
    for header in _lines(words):
        if not height*.12 <= header['y'] < height*.3:
            continue
        found = list(KEY.finditer(header['text']))
        if URL_KEY.search(header['text']):
            continue
        if found and (LINK_CONTEXT.search(header['text']) or '://' in header['text'] or '/browse/' in header['text'].lower()):
            return None
        for index, match in enumerate(found):
            if any('/' in header['text'][match.end():later.start()] for later in found[index+1:]):
                continue
            if f'{match[1]}-{match[2]}' != key:
                return None
    matches = [w for w in words if height*.12 <= w.y < height*.3 and w.confidence < 60 and any(f'{m[1]}-{m[2]}' == key for m in KEY.finditer(w.text))]
    if not matches:
        return None
    top = max(0, min(w.y for w in matches)-6)
    bottom = min(height, max(w.y+w.height for w in matches)+6)
    left = max(0, min(w.x for w in matches)-3)
    right = min(width, max(w.x+w.width for w in matches)+3)
    with Image.open(path) as image:
        crop = image.crop((left, top, right, bottom))
        crop = crop.resize((crop.width*4, crop.height*4), Image.Resampling.LANCZOS)
        buffer = io.BytesIO()
        crop.convert('RGB').save(buffer, format='PNG')
    local, _, _ = _ocr_image(buffer.getvalue(), language, 7, timeout)
    # Retain the breadcrumb's line identity so a parent before '/' stays a parent.
    recovered = [replace(w, x=w.x//4+left, y=w.y//4+top, width=max(1,(w.width+3)//4), height=max(1,(w.height+3)//4), line=matches[0].line) for w in local]
    return [w for w in words if w not in matches] + recovered


def _repair_address_spacing(words, height):
    """Restore OCR-lost query delimiters; confidence still requires a URL reread."""
    result = list(words)
    for row in _lines(words):
        if not height*.035 <= row['y'] < height*ADDRESS_BAR_BOTTOM or URL_KEY.search(row['text']):
            continue
        repaired = re.sub(r'selectedissue\s*=\s*([A-Z][A-Z0-9_]{1,19})\s*-\s*([0-9]{1,10})(?=$|[&#\s])',
                          lambda m: '&selectedissue='+m[1].upper()+'-'+m[2], row['text'], flags=re.I)
        if repaired == row['text']:
            continue
        selected = [w for _, _, w in row['spans']]
        anchor = selected[0]
        result = [w for w in result if w not in selected]
        result.append(replace(anchor, text=repaired, x=min(w.x for w in selected),
                              y=min(w.y for w in selected),
                              width=max(w.x+w.width for w in selected)-min(w.x for w in selected),
                              height=max(w.y+w.height for w in selected)-min(w.y for w in selected),
                              confidence=min(59, min(w.confidence for w in selected))))
    return result


def _read_small_key(path, box, key, language, timeout):
    with Image.open(path) as image:
        crop = ImageOps.autocontrast(image.crop(box).convert('L'))
        crop = crop.resize((crop.width*8, crop.height*8), Image.Resampling.LANCZOS)
    for threshold in (200, 180, None):
        enhanced = crop if threshold is None else crop.point(lambda value: 255 if value > threshold else 0)
        buffer = io.BytesIO()
        enhanced.save(buffer, format='PNG')
        local, _, _ = _ocr_image(buffer.getvalue(), language, 7, timeout)
        found = []
        for row in _lines(local):
            suffix = row['text'].rsplit('=', 1)[-1]
            offset = len(row['text'])-len(suffix)
            for match in KEY.finditer(suffix):
                selected = [w for a, b, w in row['spans'] if a < offset+match.end() and b > offset+match.start()]
                found.append((f'{match[1]}-{match[2]}', min(w.confidence for w in selected)))
        if len(found) == 1 and found[0][0] == key and found[0][1] >= 60:
            return found[0][1]
    return None


def _recover_small_breadcrumb(path, words, width, height, language, timeout):
    """Reread tiny, weak keys and their separators together, without guessing digits."""
    addresses = {m[1].upper() for row in _lines(words)
                 if height*.035 <= row['y'] < height*ADDRESS_BAR_BOTTOM
                 for m in URL_KEY.finditer(row['text'])}
    if len(addresses) != 1:
        return None
    key = next(iter(addresses))
    rows = [row for row in _lines(words) if height*.12 <= row['y'] < height*.3
            and KEY.search(row['text']) and not URL_KEY.search(row['text'])]
    if len(rows) != 1:
        return None
    row = rows[0]
    if LINK_CONTEXT.search(row['text']) or '://' in row['text'] or '/browse/' in row['text'].lower():
        return None
    matches = list(KEY.finditer(row['text']))
    last = matches[-1]
    current = [w for a, b, w in row['spans'] if a < last.end() and b > last.start()]
    if not current or max(w.height for w in current) > 12:
        return None
    selected = [w for _, _, w in row['spans']]
    left, top = max(0, min(w.x for w in selected)-3), max(0, min(w.y for w in selected)-6)
    right = min(width, max(w.x+w.width for w in selected)+3)
    bottom = min(height, max(w.y+w.height for w in selected)+6)
    with Image.open(path) as image:
        crop = ImageOps.autocontrast(image.crop((left, top, right, bottom)).convert('L'))
        crop = crop.resize((crop.width*8, crop.height*8), Image.Resampling.LANCZOS)
        crop = crop.point(lambda value: 255 if value > 200 else 0)
        buffer = io.BytesIO()
        crop.save(buffer, format='PNG')
    local, _, _ = _ocr_image(buffer.getvalue(), language, 7, timeout)
    recovered = [replace(w, x=w.x//8+left, y=w.y//8+top,
                         width=max(1, (w.width+7)//8), height=max(1, (w.height+7)//8),
                         line=selected[0].line) for w in local]
    # Once the whole line has established the parent separator, isolate the
    # current key from the adjacent issue-type icon to improve confidence.
    local_rows = _lines(recovered)
    if len(local_rows) == 1:
        local_matches = list(KEY.finditer(local_rows[0]['text']))
        if local_matches and local_matches[-1][1] == key.rsplit('-', 1)[0]:
            match = local_matches[-1]
            tail = [w for a, b, w in local_rows[0]['spans'] if a < match.end() and b > match.start()]
            if f'{match[1]}-{match[2]}' != key or min(w.confidence for w in tail) < 60:
                box = (max(0, min(w.x for w in tail)-3), max(0, min(w.y for w in tail)-6),
                       min(width, max(w.x+w.width for w in tail)+3), min(height, max(w.y+w.height for w in tail)+6))
                confidence = _read_small_key(path, box, key, language, timeout)
                if confidence is None:
                    confidence = _read_small_key(path, (box[0]+2, box[1], min(width, box[2]+2), box[3]), key, language, timeout)
                if confidence is not None:
                    recovered = [w for w in recovered if w not in tail]+[replace(tail[0], text=key, confidence=confidence)]
    # Confident original parent keys must survive unchanged. In particular, a parent
    # can only be excluded after its slash is actually read, never inferred.
    text = ' '.join(w.text for w in recovered)
    for match in matches[:-1]:
        original = [w for a, b, w in row['spans'] if a < match.end() and b > match.start()]
        if min(w.confidence for w in original) >= 60 and match[0] not in text:
            return None
    checked = [w for w in words if w not in selected]+recovered
    # This is provisional only: the caller still has to verify a weak URL.
    provisional = classify_header([replace(w, confidence=60) if URL_KEY.search(w.text) else w
                                   for w in checked], width, height)
    return checked if provisional and provisional['issueKey'] == key else None


def _verify_header_url(path, words, width, height, prefixes, language, timeout):
    """Re-read just the URL key when a confident header matches a weak long URL."""
    urls = [w for w in words if height*.035 <= w.y < height*ADDRESS_BAR_BOTTOM and URL_KEY.search(w.text) and w.confidence < 60]
    if not urls:
        return None
    provisional = classify_header([replace(w, confidence=60) if w in urls else w for w in words], width, height, prefixes)
    if provisional is None:
        return None
    key = provisional['issueKey']
    for word in urls:
        for match in URL_KEY.finditer(word.text):
            if match[1].upper() != key:
                continue
            # URL keys normally terminate the address. Anchor the small crop at
            # the right edge, allowing for a trailing query string when present.
            average = word.width/max(1, len(word.text))
            right = word.x+word.width-round(len(word.text[match.end(1):])*average)
            # A proportional URL's average glyph is narrower than an uppercase
            # issue key. Include its query prefix rather than clipping the M.
            key_width = max(len(key)*average*1.5, len(key)*word.height)
            box = (max(0, int(right-key_width-10)), max(0, word.y-6), min(width, int(right+10)), min(height, word.y+word.height+6))
            if box[2] <= box[0] or box[3] <= box[1]:
                continue
            with Image.open(path) as image:
                crop = image.crop(box)
                crop = crop.resize((crop.width*3, crop.height*3), Image.Resampling.LANCZOS)
                buffer = io.BytesIO()
                crop.convert('RGB').save(buffer, format='PNG')
            local, _, _ = _ocr_image(buffer.getvalue(), language, 7, timeout)
            verified = []
            for local_line in _lines(local):
                for found in KEY.finditer(local_line['text'].rsplit('=', 1)[-1]):
                    selected = [w for _,_,w in local_line['spans']]
                    if selected and min(w.confidence for w in selected) >= 60:
                        verified.append(f'{found[1]}-{found[2]}')
            if verified == [key]:
                result = classify_header([replace(w, confidence=60) if w == word else w for w in words], width, height, prefixes)
                if result:
                    result['candidates'][0]['evidence'].append('localized_url_key')
                    return result
            # The whole URL token can have low confidence despite a readable
            # suffix. Read the key itself independently of its query prefix.
            tight = (max(0, int(right-max(len(key)*average*1.5, len(key)*6)-3)),
                     max(0, word.y-4), min(width, int(right+3)), min(height, word.y+word.height+4))
            confidence = _read_small_key(path, tight, key, language, timeout)
            if confidence is None:
                # A one-pixel antialiased edge can join the query delimiter to
                # the key. Vary the border while retaining the same glyphs.
                bordered = (max(0, tight[0]-2), tight[1]+1, tight[2]-1, tight[3])
                confidence = _read_small_key(path, bordered, key, language, timeout)
            if confidence is None:
                wider = (max(0, int(right-max(len(key)*word.height*.7, len(key)*6)-3)),
                         tight[1], tight[2], tight[3])
                if wider != tight:
                    confidence = _read_small_key(path, wider, key, language, timeout)
            if confidence is not None:
                result = classify_header([replace(w, confidence=confidence) if w == word else w for w in words], width, height, prefixes)
                if result:
                    result['candidates'][0]['evidence'].append('localized_url_key')
                    return result
    return None


def _read_enlarged_line(image, box, language, timeout, line):
    crop = image.crop(box)
    scale = 6
    crop = crop.resize((crop.width*scale, crop.height*scale), Image.Resampling.LANCZOS)
    buffer = io.BytesIO()
    crop.save(buffer, format='PNG')
    local, _, _ = _ocr_image(buffer.getvalue(), language, 7, timeout)
    return [replace(w, x=w.x//scale+box[0], y=w.y//scale+box[1],
                    width=max(1, (w.width+scale-1)//scale), height=max(1, (w.height+scale-1)//scale),
                    line=line) for w in local]


def _recover_split_board_key(path, words, width, height, prefixes, language, timeout):
    """Use a broken selectedIssue token to locate two independent pixel rereads."""
    address_rows = [row for row in _lines(words) if height*.035 <= row['y'] < height*ADDRESS_BAR_BOTTOM]
    if any(URL_KEY.search(row['text']) for row in address_rows):
        return None
    fragments = []
    for row in address_rows:
        tokens = [w for _, _, w in row['spans']]
        for before, after in zip(tokens, tokens[1:]):
            prefix = re.search(r'[?&]selectedissue=([A-Z][A-Z0-9_]{1,19})-$', before.text, re.I)
            # With small text, Tesseract can join the next query parameter to
            # the issue number and read its leading ampersand as an eight.
            digits = re.match(r'^([0-9]{1,10})[&8]issueviewvariant=', after.text, re.I)
            if prefix and digits and 0 <= after.x-before.x-before.width <= after.height:
                fragments.append((before, after, prefix[1].upper(), len(digits[1])))
    if len(fragments) != 1:
        return None
    before, after, project, digit_count = fragments[0]
    if prefixes and project not in {p.upper() for p in prefixes}:
        return None
    unit = after.height
    anchors = [w for w in words if height*.12 <= w.y < height*.3
               and re.fullmatch(re.escape(project)+r'[.-][0-9]*', w.text)]
    if len(anchors) != 1 or unit < 1:
        return None
    anchor = anchors[0]
    address_box = (max(0, after.x-(len(project)+1)*unit-5), max(0, after.y-6),
                   min(width, after.x+round(digit_count*unit*.55)), min(height, after.y+unit+6))
    nearby = [w for w in words if anchor.x-3*unit <= w.x < anchor.x+12*unit
              and abs(w.y-anchor.y) <= unit//2]
    header_box = (max(0, anchor.x-3*unit), max(0, anchor.y-unit+1),
                  min(width, max(w.x+w.width for w in nearby)+5*unit), min(height, anchor.y+unit+6))
    with Image.open(path) as image:
        address = _read_enlarged_line(image, address_box, language, timeout, before.line)
        match = KEY.fullmatch(' '.join(w.text for w in address).lstrip('=- '))
        if not match or match[1] != project or len(match[2]) != digit_count:
            return None
        confidence = min(w.confidence for w in address)
        if confidence < 60:
            return None
        breadcrumb = _read_enlarged_line(image, header_box, language, timeout, anchor.line)
    removed = {before, after, *nearby}
    # Do not let a reread erase other confidently observed keys or link context.
    recovered_keys = {(key[1], key[2]) for row in _lines(breadcrumb) for key in KEY.finditer(row['text'])}
    for row in _lines(words):
        if not any(w in removed for _, _, w in row['spans']) or row['y'] < height*.12:
            continue
        if LINK_CONTEXT.search(row['text']):
            return None
        for observed in KEY.finditer(row['text']):
            selected = [w for start, end, w in row['spans'] if start < observed.end() and end > observed.start()]
            if (any(w in removed for w in selected) and min(w.confidence for w in selected) >= 60
                    and (observed[1], observed[2]) not in recovered_keys):
                return None
    key = f'{match[1]}-{match[2]}'
    verified = replace(before, text='?selectedIssue='+key, confidence=confidence)
    checked = [w for w in words if w not in removed]+[verified]+breadcrumb
    result = classify_header(checked, width, height, prefixes)
    if result:
        result['candidates'][0]['evidence'].extend(['localized_url_key', 'localized_header_key'])
        return result, checked
    return None


def recognize_image(path, language='eng+rus', psm=11, prefixes=(), timeout=60, *, fast=True):
    started = perf_counter()
    result, mode = None, 'full'
    if fast:
        mode = 'full_fallback'
        try:
            with Image.open(path) as image:
                width, height = image.size
                crop = image.crop((0, 0, width, max(1, int(height*.3))))
                # Small breadcrumb keys benefit from enlargement. Only Latin URL/key
                # text is needed here; the full pass retains the configured languages.
                crop = crop.resize((crop.width*2, crop.height*2), Image.Resampling.LANCZOS)
                buffer = io.BytesIO()
                crop.convert('RGB').save(buffer, format='PNG')
            quick_language = 'eng' if 'eng' in language.split('+') else language
            words, _, _ = _ocr_image(buffer.getvalue(), quick_language, psm, timeout)
            words = [replace(w, x=w.x//2, y=w.y//2, width=max(1, (w.width+1)//2),
                             height=max(1, (w.height+1)//2)) for w in words]
            words = _repair_address_spacing(words, height)
            result = classify_header(words, width, height, prefixes)
            if result:
                mode = 'header'
            else:
                recovered = _recover_header_words(path, words, width, height, quick_language, timeout)
                checked = recovered if recovered is not None else words
                result = classify_header(checked, width, height, prefixes)
                if result is None:
                    result = _verify_header_url(path, checked, width, height, prefixes, quick_language, timeout)
                if result is None:
                    small = _recover_small_breadcrumb(path, words, width, height, quick_language, timeout)
                    if small is not None:
                        recovered = small
                        result = classify_header(small, width, height, prefixes)
                        if result is None:
                            result = _verify_header_url(path, small, width, height, prefixes, quick_language, timeout)
                if result:
                    mode = 'header_verified_url'
                    if recovered is not None:
                        words = recovered
                        result['candidates'][0]['evidence'].append('localized_header_key')
                else:
                    split = _recover_split_board_key(path, words, width, height, prefixes, quick_language, timeout)
                    if split is not None:
                        result, words = split
                        mode = 'header_verified_url'
        except (OSError, ValueError, RuntimeError):
            # Cropping/quick OCR is optional: preserve the original recognition path.
            result = None
    if result is None:
        words, width, height = _ocr_image(path, language, psm, timeout)
        result = classify(words, width, height, prefixes)
    return {**result, 'imageWidth': width, 'imageHeight': height,
            'ocrMode': mode, 'ocrElapsedMs': round((perf_counter()-started)*1000, 1),
            'ocrWords': [{'text': w.text, 'x': w.x, 'y': w.y, 'width': w.width,
                          'height': w.height, 'confidence': w.confidence} for w in words]}


def build_intervals(frames, max_gap_ms=15000):
    if max_gap_ms <= 0:
        raise ValueError('max_gap_ms must be positive')
    result, active, previous = [], None, None

    def finish(next_frame, reason):
        nonlocal active
        if active is None:
            return
        # A next sample bounds a normal switch, but cannot justify extending across a large gap.
        bounded = next_frame is not None and reason != 'sampling_gap'
        active['endMs'] = next_frame['capturedAtMs'] if bounded else active['lastSeenMs']
        active['endReason'] = reason
        active['endEstimated'] = bounded
        active['endWindowMs'] = [active['lastSeenMs'], next_frame['capturedAtMs']] if bounded else None
        active['observedSpanMs'] = active['lastSeenMs']-active['startMs']
        active['estimatedSpanMs'] = active['endMs']-active['startMs']
        if active['audio'] is not None:
            end_offset = next_frame.get('audioOffsetMs') if bounded else active['audio']['lastSeenMs']
            active['audio']['endMs'] = end_offset
        result.append(active)
        active = None

    for frame in frames:
        t = frame['capturedAtMs']
        if previous is not None and t <= previous['capturedAtMs']:
            raise ValueError('Frames must have strictly increasing timestamps')
        gap = previous is not None and t-previous['capturedAtMs'] > max_gap_ms
        if gap:
            finish(frame, 'sampling_gap')
        key = frame.get('issueKey')
        if active and key != active['issueKey']:
            finish(frame, 'issue_changed' if key else 'unknown_frame')
        if key:
            offset = frame.get('audioOffsetMs')
            if active is None:
                active = {'issueKey': key, 'startMs': t, 'lastSeenMs': t, 'frameCount': 0,
                          'startWindowMs': [previous['capturedAtMs'], t] if previous and not gap else None,
                          'audio': {'startMs': offset, 'lastSeenMs': offset, 'endMs': offset} if offset is not None else None,
                          'screenshots': []}
            active['lastSeenMs'] = t
            active['frameCount'] += 1
            active['screenshots'].append(frame['screenshot'])
            if active['audio'] is not None:
                if offset is None:
                    active['audio'] = None
                else:
                    active['audio']['lastSeenMs'] = offset
        previous = frame
    finish(None, 'end_of_input')

    return result


def analyze(directory, language='eng+rus', psm=11, prefixes=(), max_gap_ms=15000, progress=None):
    frames = load_frames(directory)
    for n, frame in enumerate(frames, 1):
        if progress:
            progress(n, len(frames), frame['screenshot'])
        frame.update(recognize_image(Path(directory)/frame['screenshot'], language, psm, prefixes))
    return assemble_report(directory, frames, language, psm, prefixes, max_gap_ms)


def assemble_report(directory, frames, language='eng+rus', psm=11, prefixes=(), max_gap_ms=15000):
    intervals = build_intervals(frames, max_gap_ms)
    return {'schemaVersion': 1, 'sourceDirectory': str(Path(directory).resolve()),
            'generatedAt': datetime.now(timezone.utc).isoformat(),
            'settings': {'language': language, 'psm': psm, 'prefixes': list(prefixes), 'maxGapMs': max_gap_ms},
            'timingNote': 'startMs/lastSeenMs are observed; endMs is the next sample estimate when endEstimated=true. No visibility is inferred across sampling gaps or after the last sample.',
            'scoreNote': 'Heuristic scores are not calibrated probabilities. Unknown includes boards, unrelated screens and unreadable cards.',
            'issueKeys': sorted({i['issueKey'] for i in intervals}), 'intervals': intervals, 'frames': frames}
