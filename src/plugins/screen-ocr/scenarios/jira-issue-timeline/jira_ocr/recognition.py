"""Tesseract TSV parsing and deliberately conservative spatial heuristics."""
import csv
from dataclasses import dataclass
import io
import re


@dataclass(frozen=True)
class Word:
    text: str
    x: int
    y: int
    width: int
    height: int
    confidence: float
    line: tuple


KEY = re.compile(r'(?<![A-Za-z0-9_/=?&.-])([A-Z][A-Z0-9_]{1,19})\s*[-–—]\s*([0-9]{1,10})(?![A-Za-z0-9_])')
URL_KEY = re.compile(r'(?:/browse/|[?&]selectedissue=)([A-Z][A-Z0-9_]{1,19}-[0-9]{1,10})(?=$|[&#\s])', re.I)
# Screen sharing and stacked browser panels can place the address at 12–14%.
# Keep this bound shared with the localized header/URL rereads.
ADDRESS_BAR_BOTTOM = .16
LINK_CONTEXT = re.compile(r'\b(?:relates to|is blocked by|blocks|duplicates|is duplicated by|linked issues)\b|связана? с|блокирует|заблокирована|дублирует', re.I)
LABELS = {
    'description': ('description', 'описание'),
    'activity': ('activity', 'активность', 'комментарии', 'comments', 'история'),
    'details': ('details', 'сведения', 'детали', 'priority', 'приоритет', 'issue type', 'тип задачи'),
    'people': ('people', 'assignee', 'reporter', 'исполнитель', 'автор'),
    'dates': ('dates', 'created', 'updated', 'создано', 'обновлено'),
}


def parse_tsv(text):
    words, width, height = [], 0, 0
    for row in csv.DictReader(io.StringIO(text), delimiter='\t', quoting=csv.QUOTE_NONE):
        if row['level'] == '1':
            width, height = int(row['width']), int(row['height'])
        if row['level'] == '5' and (row.get('text') or '').strip():
            words.append(Word(row['text'].strip(), int(row['left']), int(row['top']),
                              int(row['width']), int(row['height']), float(row['conf']),
                              tuple(int(row[k]) for k in ('block_num', 'par_num', 'line_num'))))
    if width <= 0 or height <= 0:
        raise ValueError('Tesseract returned no page dimensions')
    return words, width, height


def _lines(words):
    groups = {}
    for word in words:
        groups.setdefault(word.line, []).append(word)
    lines = []
    for group in groups.values():
        group.sort(key=lambda w: w.x)
        text, spans = '', []
        for word in group:
            start = len(text)
            text += word.text + ' '
            spans.append((start, len(text)-1, word))
        lines.append({'text': text.strip(), 'x': min(w.x for w in group),
                      'y': min(w.y for w in group), 'spans': spans})
    return lines


def classify_header(words, width, height, prefixes=()):
    """Accept only an unambiguous, confident URL and content-header match.

    Coordinates are relative to the original image, even for a cropped OCR pass.
    None requests the existing full-image classifier.
    """
    addresses, headers = {}, []
    allowed = {p.upper() for p in prefixes}
    for line in _lines(words):
        text = line['text']
        if height*.035 <= line['y'] < height*ADDRESS_BAR_BOTTOM:
            for match in URL_KEY.finditer(text):
                selected = [w for a, b, w in line['spans'] if a < match.end() and b > match.start()]
                if selected:
                    key = match[1].upper()
                    addresses[key] = min(addresses.get(key, 100), min(w.confidence for w in selected))
        if not height*.12 <= line['y'] < height*.3:
            continue
        if LINK_CONTEXT.search(text) or URL_KEY.search(text) or '://' in text or '/browse/' in text.lower():
            continue
        matches = list(KEY.finditer(text))
        for index, match in enumerate(matches):
            # Breadcrumb parents are not the current issue.
            if any('/' in text[match.end():m.start()] for m in matches[index+1:]):
                continue
            selected = [w for a, b, w in line['spans'] if a < match.end() and b > match.start()]
            if selected:
                headers.append((f'{match[1]}-{match[2]}', selected))
    if len(addresses) != 1 or len(headers) != 1:
        return None
    key, selected = headers[0]
    if key not in addresses or (allowed and key.rsplit('-', 1)[0] not in allowed):
        return None
    if addresses[key] < 60:
        return None
    confidence = min(w.confidence for w in selected)
    if confidence < 60:
        return None
    candidate = {'issueKey': key, 'x': selected[0].x, 'y': min(w.y for w in selected),
                 'ocrConfidence': confidence, 'source': 'content', 'score': .96,
                 'accepted': True, 'evidence': ['matching_url_and_header'], 'rejectionReasons': []}
    return {'issueKey': key, 'classification': 'open_issue', 'score': .96,
            'reason': 'matching_url_and_header', 'candidates': [candidate]}


def classify(words, width, height, prefixes=()):
    lines = _lines(words)
    headers = list(lines)
    # Address-bar keys are evidence only when a content header and fields exist.
    # Use the content's left edge: breadcrumbs can end far right of the title.
    for address in lines:
        if not height*.035 <= address['y'] < height*ADDRESS_BAR_BOTTOM:
            continue
        for match in URL_KEY.finditer(address['text']):
            selected = [w for a, b, w in address['spans'] if a < match.end() and b > match.start()]
            confidence = min(w.confidence for w in selected)
            for anchor in lines:
                if not height*.25 < anchor['y'] < height*.5:
                    continue
                if anchor['text'].lower().strip() not in LABELS['description']:
                    continue
                for crumb in lines:
                    if not height*.12 < crumb['y'] < height*.3 or not 0 < anchor['y']-crumb['y'] < height*.22:
                        continue
                    if not anchor['x']-width*.02 <= crumb['x'] <= anchor['x']+width*.35:
                        continue
                    key = match[1].upper()
                    word = Word(key, anchor['x'], crumb['y'], 1, 1, confidence, ())
                    headers.append({'text': key, 'x': anchor['x'], 'y': crumb['y'],
                                    'spans': [(0, len(key), word)], 'source': 'address_bar'})
    candidates = []
    allowed = {p.upper() for p in prefixes}
    for line in headers:
        for match in KEY.finditer(line['text']):
            if allowed and match[1] not in allowed:
                continue
            selected = [w for a, b, w in line['spans'] if a < match.end() and b > match.start()]
            if not selected:
                continue
            x, y = selected[0].x, min(w.y for w in selected)
            # In a slash-separated breadcrumb, only the final key is current.
            later = list(KEY.finditer(line['text'], match.end()))
            parent = any('/' in line['text'][match.end():m.start()] for m in later)
            layout_x = line['x'] if '/' in line['text'] and len(list(KEY.finditer(line['text']))) > 1 else x
            confidence = min(w.confidence for w in selected)
            key = f'{match[1]}-{match[2]}'
            groups, anchors, title = set(), set(), False
            for other in lines:
                # Labels below the header, aligned to the content or the right-hand details column.
                if not (y + height*.035 < other['y'] < y + height*.65):
                    continue
                if not (layout_x-width*.16 <= other['x'] <= layout_x+width*.55):
                    continue
                text = other['text'].lower()
                found = {group for group, names in LABELS.items()
                         if any(re.search(r'(?<!\w)' + re.escape(name) + r'(?!\w)', text) for name in names)}
                groups.update(found)
                if abs(other['x']-layout_x) <= width*.16:
                    anchors.update(found & {'description', 'activity'})
                    if other['y'] < y+height*.11 and not found and len(text) >= 8:
                        title = True
            reasons = []
            if parent:
                reasons.append('parent_breadcrumb')
            if not title:
                reasons.append('no_issue_title_below_key')
            if LINK_CONTEXT.search(line['text']):
                reasons.append('linked_issue_context')
            if y < height*.08:
                reasons.append('browser_chrome_or_top_edge')
            if y > height*.55:
                reasons.append('key_below_header_region')
            if confidence < 50:
                reasons.append('low_key_ocr_confidence')
            if not anchors:
                reasons.append('no_aligned_description_or_activity')
            if len(groups) < 2:
                reasons.append('insufficient_issue_fields')
            if '://' in line['text'] or '/browse/' in line['text'].lower():
                reasons.append('url_line')
            score = round(min(.99, .4 + .12*min(len(groups), 3) + (.08 if title else 0)), 2)
            candidates.append({'issueKey': key, 'x': x, 'y': y, 'ocrConfidence': confidence,
                               'source': line.get('source', 'content'),
                               'score': score if not reasons else 0, 'accepted': not reasons,
                               'evidence': sorted(groups), 'rejectionReasons': reasons})
    best = {}
    for candidate in candidates:
        if candidate['accepted'] and candidate['score'] > best.get(candidate['issueKey'], {}).get('score', -1):
            best[candidate['issueKey']] = candidate
    ranked = sorted(best.values(), key=lambda c: c['score'], reverse=True)
    ambiguous = len(ranked) > 1 and ranked[0]['score']-ranked[1]['score'] <= .12
    winner = ranked[0] if ranked and not ambiguous else None
    return {'issueKey': winner['issueKey'] if winner else None,
            'classification': 'open_issue' if winner else 'unknown',
            'score': winner['score'] if winner else 0,
            'reason': 'issue_fields_near_header' if winner else 'ambiguous_headers' if ambiguous else 'no_supported_header',
            'candidates': candidates}
