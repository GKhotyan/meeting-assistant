"""Generate anonymous screenshots with browser address and Jira breadcrumb text."""
from PIL import Image, ImageDraw, ImageFont

from jira_ocr.recognition import Word


def draw_text(image, text, x, y, size, number, confidence=95):
    draw = ImageDraw.Draw(image)
    font = ImageFont.load_default(size=size)
    left, top, right, bottom = draw.textbbox((0, 0), text, font=font)
    draw.text((x-left, y-top), text, font=font, fill='black')
    return Word(text, x, y, right-left, bottom-top, confidence, (number, 1, 1))


def issue_frame(key, address='browse'):
    image = Image.new('RGB', (1826, 1028), 'white')
    url = f'jira.test/browse/{key}' if address == 'browse' else f'jira.test/board?selectedIssue={key}'
    draw_text(image, url, 150, 45, 26, 1)
    draw_text(image, key, 510, 160, 16, 2)
    return image
