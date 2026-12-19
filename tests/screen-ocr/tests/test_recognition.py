import unittest
from jira_ocr.recognition import Word, classify, parse_tsv


def line(text, x, y, n, confidence=95):
    words = []
    for part in text.split():
        words.append(Word(part, x, y, len(part)*10, 20, confidence, (1, 1, n)))
        x += len(part)*10+10
    return words


def card(key='ABC-123', x=300, y=170):
    return (line(key, x, y, 1) + line('Fix payment processing', x, y+55, 2)
            + line('Description', x, y+140, 3) + line('Activity', x, y+350, 4)
            + line('Assignee', x+550, y+140, 5))


class RecognitionTests(unittest.TestCase):
    def test_jira_headers_with_shifted_layouts_and_background_issues(self):
        for width, height, x, y, key, header, address in [
            (1826, 1028, 538, 147, 'DEMO-1206', 'DEMO-1061 / DEMO-1206', 'board?selectedIssue=DEMO-1206'),
            (1582, 1028, 483, 238, 'DEMO-1216', 'DEMO-1216', 'browse/DEMO-1216'),
            (1400, 1000, 300, 170, 'DEMO-1172', 'unreadable', 'browse/DEMO-1172'),
        ]:
            with self.subTest(key=key):
                words = card(header, x, y) + line(f'jira.test/{address}', 174, 60, 6)
                words += line('DEMO-999', 30, 230, 7) + line('relates to DEMO-888', x, y+450, 8)
                self.assertEqual(classify(words, width, height)['issueKey'], key)

    def test_parent_breadcrumb_without_url(self):
        words = card('HRM-1061 / HRM-1206')
        self.assertEqual(classify(words, 1400, 1000)['issueKey'], 'HRM-1206')

    def test_url_alone_is_not_a_card(self):
        self.assertIsNone(classify(line('jira.test/browse/HRM-1172', 200, 60, 1), 1400, 1000)['issueKey'])

    def test_url_requires_supported_content_and_respects_prefix(self):
        words = card('unreadable') + line('jira.test/browse/HRM-1172', 200, 60, 9)
        self.assertEqual(classify(words, 1400, 1000)['issueKey'], 'HRM-1172')
        self.assertIsNone(classify(words, 1400, 1000, prefixes=('ABC',))['issueKey'])

    def test_full_card(self):
        self.assertEqual(classify(card(), 1400, 1000)['issueKey'], 'ABC-123')

    def test_board_keys_are_not_open_cards(self):
        words = line('Active sprints Backlog', 50, 100, 1)
        for n in range(4):
            words += line(f'ABC-{n+1} Fix payment', 80+n*300, 260, n+2)
        self.assertIsNone(classify(words, 1400, 1000)['issueKey'])

    def test_overlay_excludes_background_keys(self):
        words = card() + line('ABC-999', 30, 230, 8) + line('ABC-888', 1180, 230, 9)
        self.assertEqual(classify(words, 1400, 1000)['issueKey'], 'ABC-123')

    def test_linked_issue_is_not_header(self):
        words = card() + line('relates to XYZ-456', 300, 750, 8)
        self.assertEqual(classify(words, 1400, 1000)['issueKey'], 'ABC-123')

    def test_address_bar_is_not_header(self):
        words = card() + line('https://jira.test/browse/XYZ-456', 200, 30, 9)
        self.assertEqual(classify(words, 1400, 1000)['issueKey'], 'ABC-123')

    def test_ambiguous_headers_abstain(self):
        words = card() + line('XYZ-456', 500, 170, 10)
        self.assertIsNone(classify(words, 1400, 1000)['issueKey'])

    def test_split_key_and_prefix_filter(self):
        words = card('ABC - 123')
        self.assertEqual(classify(words, 1400, 1000)['issueKey'], 'ABC-123')
        self.assertIsNone(classify(words, 1400, 1000, prefixes=('XYZ',))['issueKey'])

    def test_low_confidence_key_abstains(self):
        words = card()[1:] + line('ABC-123', 300, 170, 1, 15)
        self.assertIsNone(classify(words, 1400, 1000)['issueKey'])

    def test_nearby_background_key_does_not_steal_card_fields(self):
        words = card() + line('XYZ-999', 100, 230, 8)
        self.assertEqual(classify(words, 1400, 1000)['issueKey'], 'ABC-123')

    def test_link_above_description_without_readable_header_is_not_card(self):
        words = card()[1:] + line('relates to XYZ-456', 300, 250, 8)
        self.assertIsNone(classify(words, 1400, 1000)['issueKey'])

    def test_russian_card(self):
        words = (line('ABC-123', 300, 170, 1) + line('Исправить обработку платежей', 300, 225, 2)
                 + line('Описание', 300, 310, 3) + line('Активность', 300, 520, 4))
        self.assertEqual(classify(words, 1400, 1000)['issueKey'], 'ABC-123')

    def test_tsv_dimensions_and_words(self):
        tsv = ('level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n'
               '1\t1\t0\t0\t0\t0\t0\t0\t1400\t1000\t-1\t\n'
               '5\t1\t1\t1\t1\t1\t300\t170\t70\t20\t95.2\tABC-123\n')
        words, width, height = parse_tsv(tsv)
        self.assertEqual((width, height, words[0].text), (1400, 1000, 'ABC-123'))
