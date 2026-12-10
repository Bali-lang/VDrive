import hashlib
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import wave

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from flac_file import prepare, validate
from flac import FLACError

FFMPEG = os.environ.get('FFMPEG', 'ffmpeg')


def encode(file, rate, bits, channels):
    subprocess.run([FFMPEG, '-v', 'error', '-f', 'lavfi', '-i',
                    'aevalsrc=0.8*sin(2*PI*933*t)+0.01:s=%d:d=2.3' % rate,
                    '-ac', str(channels), '-sample_fmt', 's16' if bits == 16 else 's32',
                    '-c:a', 'flac', str(file)], check=True)


def pcm(file):
    return subprocess.check_output([FFMPEG, '-v', 'error', '-i', str(file), '-f', 's32le', '-'])


class NativeLosslessFiles(unittest.TestCase):
    def test_exact_samples_and_native_rate_depth_channels_including_seek(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for rate, bits, channels in [(44100, 16, 1), (48000, 24, 2), (96000, 24, 2), (192000, 24, 2)]:
                with self.subTest(rate=rate, bits=bits, channels=channels):
                    source = root / ('%d-%d-%d.flac' % (rate, bits, channels))
                    encode(source, rate, bits, channels)
                    original_hash = hashlib.sha256(source.read_bytes()).hexdigest()
                    expected = pcm(source)
                    info = validate(str(source))
                    self.assertEqual((info['sampleRate'], info['bitsPerSample'], info['channels']), (rate, bits, channels))
                    for target_ms in [0, 731]:
                        target = root / ('%d-%d-%d-%d.wav' % (rate, bits, channels, target_ms))
                        result = prepare(str(source), str(target), target_ms)
                        offset = target_ms * rate // 1000
                        self.assertEqual(result['offsetFrames'], offset)
                        with wave.open(str(target), 'rb') as wav:
                            self.assertEqual((wav.getframerate(), wav.getsampwidth()*8, wav.getnchannels()), (rate, bits, channels))
                        self.assertEqual(pcm(target), expected[offset*channels*4:])
                        self.assertFalse(Path(str(target)+'.part').exists())
                    self.assertEqual(hashlib.sha256(source.read_bytes()).hexdigest(), original_hash)

    def test_limits_truncation_existing_targets_and_symlinks_are_not_published(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source.flac'
            encode(source, 48000, 24, 2)
            target = root / 'output.wav'
            with self.assertRaises(FLACError):
                prepare(str(source), str(target), 0, max_output_bytes=100)
            self.assertFalse(target.exists())
            target.write_bytes(b'keep existing file')
            with self.assertRaises(FLACError):
                prepare(str(source), str(target))
            self.assertEqual(target.read_bytes(), b'keep existing file')
            link = root / 'linked.flac'
            link.symlink_to(source)
            with self.assertRaises(OSError):
                validate(str(link))
            truncated = root / 'truncated.flac'
            body = source.read_bytes()
            truncated.write_bytes(body[:len(body)//2])
            with self.assertRaises(FLACError):
                prepare(str(truncated), str(root / 'broken.wav'))
            self.assertFalse((root / 'broken.wav').exists())
            self.assertFalse((root / 'broken.wav.part').exists())

    def test_unknown_stream_sample_count_is_counted_without_resampling(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / 'source.flac'
            encode(source, 44100, 16, 2)
            body = bytearray(source.read_bytes())
            packed = int.from_bytes(body[18:26], 'big') & ~((1 << 36) - 1)
            body[18:26] = packed.to_bytes(8, 'big')
            source.write_bytes(body)
            target = root / 'unknown-count.wav'
            result = prepare(str(source), str(target), 731)
            self.assertEqual(pcm(target), pcm(source)[result['offsetFrames']*2*4:])
            self.assertGreater(result['sourceFrames'], 0)


if __name__ == '__main__':
    unittest.main()
