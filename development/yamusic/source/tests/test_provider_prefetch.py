import io
import sys
import time
import threading
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from provider import Provider
from metadata_tags import read_tags


class ParallelMetadata(unittest.TestCase):
    def test_slow_optional_artwork_does_not_hold_completed_audio(self):
        song = (bytes.fromhex('fffb9000') + bytes(413)) * 800
        started, release, finished = threading.Event(), threading.Event(), threading.Event()
        test = self

        class Response(io.BytesIO):
            headers = {'Content-Length': str(len(song))}

            def read(self, size=-1):
                test.assertTrue(started.wait(1), 'metadata starts before audio transfer finishes')
                return super().read(size)

        class Web:
            def open(self, *args, **kwargs):
                return Response(song)

        def slow_metadata(*args, **kwargs):
            started.set()
            release.wait(3)
            finished.set()
            return {}

        with tempfile.TemporaryDirectory() as root, patch('provider.prepare_metadata', side_effect=slow_metadata):
            api = Provider(web=Web())
            with patch.object(api, 'file_info', return_value={'url': 'https://cdn.invalid/song', 'codec': 'mp3'}):
                try:
                    began = time.monotonic()
                    result = api.download('42', str(Path(root) / 'audio.mp3'))
                    self.assertLess(time.monotonic() - began, .6)
                    self.assertFalse(finished.is_set(), 'ready audio is published while slow artwork remains optional')
                    self.assertGreater(result['bytes'], 0)
                finally:
                    release.set()
                    self.assertTrue(finished.wait(1))

    def test_verified_text_and_cover_can_finish_during_audio_transfer(self):
        song = (bytes.fromhex('fffb9000') + bytes(413)) * 800
        started = threading.Event()

        class Response(io.BytesIO):
            headers = {'Content-Length': str(len(song))}

            def read(self, size=-1):
                if not started.wait(1):
                    raise AssertionError('metadata did not overlap audio')
                time.sleep(.01)
                return super().read(size)

        class Web:
            def open(self, *args, **kwargs):
                return Response(song)

        def metadata(*args, **kwargs):
            started.set()
            return {'title': 'Проверено API', 'artist': 'Исполнитель', 'replace_tags': True}

        with tempfile.TemporaryDirectory() as root, patch('provider.prepare_metadata', side_effect=metadata):
            api = Provider(web=Web())
            target = Path(root) / 'audio.mp3'
            with patch.object(api, 'file_info', return_value={'url': 'https://cdn.invalid/song', 'codec': 'mp3'}):
                result = api.download('42', str(target))
            self.assertTrue(result['source']['tagsApplied'])
            with target.open('rb') as stream:
                self.assertEqual(read_tags(stream).values()['TIT2'], 'Проверено API')


if __name__ == '__main__':
    unittest.main()
