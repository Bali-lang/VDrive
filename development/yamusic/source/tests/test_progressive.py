import io
import json
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from progressive import stream, Meter
from provider import MusicError

SONG = (bytes.fromhex('fffb9000') + bytes(413)) * 300

class Response(io.BytesIO):
    status = 200
    def __init__(self, body, headers=None, status=200):
        super().__init__(body)
        self.headers = headers or {'Content-Length': str(len(SONG)), 'ETag': '"original"'}
        self.status = status

class Progressive(unittest.TestCase):
    def run_stream(self, web, root):
        class API:
            credentials = {'plus': True}
            def file_info(self, *args):
                return {'url': 'https://cdn.invalid/signed', 'codec': 'mp3', 'quality': 'nq'}
        api = API(); api.web = web
        return stream(api, '42', str(Path(root)/'audio.mp3'), verified={'durationMs': 7800})

    def test_start_status_before_full_download_and_atomic_finish(self):
        with tempfile.TemporaryDirectory() as root:
            target=Path(root)/'audio.mp3'
            test=self
            class Web:
                def open(self, *args, **kwargs):
                    class Checked(Response):
                        def read(self, n=-1):
                            if self.tell():
                                state=json.loads(Path(str(target)+'.json').read_text())
                                test.assertGreater(state['bytes'], 0)
                                test.assertFalse(state['complete'])
                                test.assertFalse(Path(str(target)+'.done').exists())
                            return super().read(n)
                    return Checked(SONG)
            self.run_stream(Web(), root)
            self.assertEqual(target.read_bytes(), SONG)
            state=json.loads(Path(str(target)+'.json').read_text())
            self.assertTrue(state['complete']);self.assertGreater(state['availableMs'], 7000)
            self.assertTrue(Path(str(target)+'.done').exists())
            self.assertNotIn('signed', json.dumps(state))

    def test_retry_uses_range_and_validator_without_duplicate_bytes(self):
        requests=[]
        class Web:
            def open(self, url, headers=None, **kwargs):
                requests.append(headers)
                if len(requests)==1:return Response(SONG[:32768])
                at=32768
                return Response(SONG[at:], {'Content-Range': 'bytes %d-%d/%d'%(at,len(SONG)-1,len(SONG)), 'ETag':'"original"'},206)
        with tempfile.TemporaryDirectory() as root, patch('progressive.time.sleep'):
            self.run_stream(Web(), root)
            self.assertEqual((Path(root)/'audio.mp3').read_bytes(), SONG)
            self.assertEqual(requests[1], {'Range':'bytes=32768-', 'If-Range':'"original"'})

    def test_changed_representation_is_never_spliced_into_playing_file(self):
        for wrong in ('etag','range','ignored'):
            requests=[]
            class Web:
                def open(self, *args, **kwargs):
                    requests.append(1)
                    if len(requests)==1:return Response(SONG[:32768])
                    return Response(SONG[32768:], {'Content-Range':'bytes %d-%d/%d'%(32768+(wrong=='range'),len(SONG)-1,len(SONG)), 'ETag':'"changed"' if wrong=='etag' else '"original"'},200 if wrong=='ignored' else 206)
            with tempfile.TemporaryDirectory() as root, patch('progressive.time.sleep'):
                with self.assertRaises(MusicError):self.run_stream(Web(),root)
                target=Path(root)/'audio.mp3'
                self.assertEqual(target.read_bytes(), SONG[:32768])
                self.assertTrue(Path(str(target)+'.error').exists())
                self.assertFalse(Path(str(target)+'.done').exists())

    def test_incremental_id3_and_mp3_meter_matches_all_chunk_sizes(self):
        data=b'ID3\x04\x00\x00\x00\x00\x00\x05abcde'+SONG
        for size in (1,7,417,16384):
            meter=Meter()
            for at in range(0,len(data),size):meter.feed(data[at:at+size])
            meter.feed(b'',True)
            self.assertEqual(meter.frames,300)
            self.assertEqual(meter.ms,300*1152*1000//44100)

if __name__=='__main__':unittest.main()
