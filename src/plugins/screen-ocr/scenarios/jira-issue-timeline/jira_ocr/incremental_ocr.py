"""Small resumable OCR batches; only a final report enters downstream stages."""
import hashlib
import json
import os
from pathlib import Path
import tempfile

from .pipeline import assemble_report, load_frames, recognize_image


class IncrementalOCR:
    VERSION = 3

    def __init__(self, cache, language):
        self.cache = Path(cache)
        self.language = language
        if self.cache.is_symlink() or self.cache.parent.is_symlink():
            raise ValueError('Некорректный каталог кэша OCR')
        self.cache.mkdir(parents=True, exist_ok=True)

    def _write(self, path, value):
        fd, temporary = tempfile.mkstemp(prefix='.frame-', dir=self.cache)
        try:
            with os.fdopen(fd, 'w') as stream:
                json.dump(value, stream, ensure_ascii=False, allow_nan=False)
            os.replace(temporary, path)
        finally:
            Path(temporary).unlink(missing_ok=True)

    def process(self, directory, final=False, manifest=None, batch=4):
        directory = Path(directory)
        images = {p.name: p for p in directory.iterdir() if p.suffix.lower() in ('.png', '.jpg', '.jpeg')}
        expected = set(images)
        if manifest is not None:
            expected.update(item.get('name', '') for item in manifest if isinstance(item, dict) and item.get('kind') == 'screenshot')
        unready = {item.get('name') for item in (manifest or []) if isinstance(item,dict) and item.get('kind')=='screenshot' and item.get('status') != 'ready'} if final else set()
        frames, pending, recognized = [], 0, 0
        for name in sorted(expected):
            path = directory/name
            sidecar = path.with_name(path.name+'.json')
            if name in unready or not name or path.parent != directory or path.is_symlink() or sidecar.is_symlink() or not path.is_file() or not sidecar.is_file():
                pending += 1
                continue
            cache = self.cache/(hashlib.sha256(name.encode()).hexdigest()+'.json')
            if cache.is_symlink():
                raise ValueError('Некорректный файл кэша OCR')
            try:
                stat = path.stat()
                metadata = sidecar.read_bytes()
                signature = [self.VERSION, self.language, stat.st_size, stat.st_mtime_ns, hashlib.sha256(metadata).hexdigest()]
                try:
                    saved = json.loads(cache.read_text())
                except (ValueError, OSError):
                    saved = {}
                if saved.get('signature') == signature:
                    frames.append(saved['frame'])
                    continue
                if recognized >= batch:
                    pending += 1
                    continue
                frame = load_frames(directory, names={name})[0]
                digest = hashlib.sha256(path.read_bytes()).hexdigest()
                frame.update(recognize_image(path, self.language))
                after = path.stat()
                if (stat.st_size, stat.st_mtime_ns) != (after.st_size, after.st_mtime_ns) or sidecar.read_bytes() != metadata:
                    pending += 1
                    continue
                self._write(cache, {'signature': signature, 'digest': digest, 'frame': frame})
                frames.append(frame)
                recognized += 1
            except (ValueError, OSError):
                pending += 1
        frames.sort(key=lambda frame: (frame['capturedAtMs'], frame['screenshot']))
        report = assemble_report(directory, frames, self.language)
        report['_incremental'] = {'final': bool(final and not pending), 'processed': len(frames), 'pending': pending, 'total': len(expected)}
        return report
