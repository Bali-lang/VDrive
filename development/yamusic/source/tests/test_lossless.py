import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from flac import Meter, FLACError, validate
from pcm_codec import Decoder, CodecError
from progressive import stream
from provider import Provider, MusicError

FFMPEG = os.environ.get('FFMPEG', '/tmp/vkvideo-dev/ffmpeg')


def encode(path, rate=48000, depth=16, channels=2, duration=2):
    subprocess.run([FFMPEG, '-v', 'error', '-f', 'lavfi', '-i',
                    'sine=frequency=921:sample_rate=%d:duration=%s' % (rate, duration),
                    '-ac', str(channels), '-sample_fmt', 's16' if depth == 16 else 's32',
                    '-c:a', 'flac', str(path)], check=True)
    return path.read_bytes()


def decode(path):
    d = Decoder(str(path))
    out = bytearray()
    try:
        d.start()
        while True:
            chunk = d.read(4096)
            if not chunk:
                break
            out.extend(chunk)
    finally:
        d.close()
    return bytes(out)


class Lossless(unittest.TestCase):
    def test_native_flac_matches_independent_pcm_at_48k_and_duplicates_mono(self):
        with tempfile.TemporaryDirectory() as root:
            for channels in (1, 2):
                file = Path(root) / ('source%d.flac' % channels)
                encode(file, channels=channels)
                expected = subprocess.check_output([FFMPEG, '-v', 'error', '-i', str(file),
                                                    '-ac', '2', '-ar', '48000', '-f', 's16le', '-'])
                if channels == 1:
                    # ffmpeg's default mono->stereo matrix attenuates by sqrt(2).
                    mono = subprocess.check_output([FFMPEG, '-v', 'error', '-i', str(file), '-f', 's16le', '-'])
                    expected = b''.join(mono[i:i+2] * 2 for i in range(0, len(mono), 2))
                self.assertEqual(decode(file), expected)

    def test_flac_rates_depths_incremental_headers_and_truncated_audio(self):
        with tempfile.TemporaryDirectory() as root:
            for rate, depth in ((44100, 16), (48000, 24), (96000, 24), (192000, 24)):
                file = Path(root) / ('%d-%d.flac' % (rate, depth))
                body = encode(file, rate, depth)
                meter = Meter()
                for at in range(0, len(body), 7):
                    meter.feed(body[at:at+7])
                meter.feed(b'', True)
                self.assertEqual(meter.info['sampleRate'], rate)
                self.assertEqual(meter.info['bitsPerSample'], depth)
                self.assertEqual(meter.ms, 2000)
                self.assertEqual(len(decode(file)), 48000 * 2 * 4)
            bad = Path(root) / 'truncated.flac'
            bad.write_bytes(body[:-100])
            with self.assertRaises((CodecError, FLACError)):
                validate(str(bad))
            with self.assertRaises(FLACError):
                Meter().feed(b'not a flac', True)

    def test_growing_flac_starts_and_seeks_without_the_undownloaded_tail(self):
        with tempfile.TemporaryDirectory() as root:
            file, growing = Path(root) / 'source.flac', Path(root) / 'growing.audio'
            body = encode(file, 44100, duration=30)
            self.assertGreater(len(body), 131072)
            full = decode(file)
            growing.write_bytes(body[:131072])
            d = Decoder(str(growing), str(growing)+'.done', str(growing)+'.error', 137)
            result, errors = [], []
            def run():
                try:
                    d.start()
                    result.append(d.read(24000))
                except Exception as e:
                    errors.append(e)
            thread = threading.Thread(target=run, daemon=True)
            thread.start()
            thread.join(2)
            try:
                self.assertFalse(thread.is_alive(), 'FLAC seek scanned or waited for the tail')
                self.assertFalse(errors)
                self.assertEqual(result[0], full[137*48*4:(137*48+24000)*4])
            finally:
                d.cancel()
                thread.join(2)
                if not thread.is_alive():
                    d.close()

    def test_waiting_flac_decode_is_cancellable(self):
        with tempfile.TemporaryDirectory() as root:
            file = Path(root) / 'waiting.flac'
            file.write_bytes(b'fLaC')
            d = Decoder(str(file), str(file)+'.done', str(file)+'.error')
            errors = []
            def run():
                try:
                    d.start()
                except CodecError as e:
                    errors.append(e)
            thread = threading.Thread(target=run, daemon=True)
            thread.start()
            time.sleep(.03)
            d.cancel()
            thread.join(2)
            self.assertFalse(thread.is_alive())
            d.close()
            self.assertTrue(errors)

    def test_progressive_and_offline_download_preserve_actual_flac_bytes(self):
        with tempfile.TemporaryDirectory() as root:
            root = Path(root)
            body = encode(root / 'input.flac')
            target = root / 'stream.audio'
            seen = []
            class Response(io.BytesIO):
                status = 200
                headers = {'Content-Length': str(len(body))}
                def read(self, size=-1):
                    if self.tell():
                        seen.append(json.loads(Path(str(target)+'.json').read_text()))
                    return super().read(size)
            class Web:
                def open(self, *args, **kwargs):
                    return Response(body)
            api = Provider({'access_token': 'fixture', 'uid': '99', 'plus': True}, web=Web())
            source = {'url': 'https://cdn.invalid/secret-signed-url', 'codec': 'flac',
                      'requestedQuality': 'lossless', 'quality': 'lossless', 'fallback': False}
            with patch.object(api, 'file_info', side_effect=lambda *a: dict(source)):
                result = stream(api, '42', str(target), 'lossless')
                self.assertEqual(target.read_bytes(), body)
                self.assertEqual(result['source']['codec'], 'flac')
                self.assertEqual(result['source']['bitsPerSample'], 16)
                self.assertNotIn('secret-signed', json.dumps(seen))
                self.assertTrue(any(not x['complete'] for x in seen))
                saved = root / 'offline.audio'
                # The offline response has no stream-status observation.
                api.web.open = lambda *a, **k: io_response(body)
                result = api.download('42', str(saved), 'lossless')
                self.assertEqual(saved.read_bytes(), body)
                self.assertEqual(result['source']['codec'], 'flac')
                self.assertEqual(result['durationMs'], 2000)


def io_response(body):
    response = io.BytesIO(body)
    response.headers = {'Content-Length': str(len(body))}
    return response


if __name__ == '__main__':
    unittest.main()
