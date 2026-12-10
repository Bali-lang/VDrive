"""Real host-only MP3 decoding tests. FFMPEG is never shipped to MGU."""
import array
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from mp3 import Index, MP3Error, header, prepare

FFMPEG = os.environ.get('FFMPEG', '/tmp/vkvideo-dev/ffmpeg')


def run(*args):
    return subprocess.check_output([FFMPEG, '-v', 'error', *map(str, args)], stderr=subprocess.PIPE)


def decode(path):
    result = array.array('f')
    result.frombytes(run('-i', path, '-ac', 1, '-f', 'f32le', '-'))
    return result


class Frames(unittest.TestCase):
    def test_crc_protected_audio(self):
        with tempfile.TemporaryDirectory(prefix='yamusic-crc-') as folder:
            source, protected, fragment = [Path(folder) / name for name in ('source.mp3', 'protected.mp3', 'fragment.mp3')]
            run('-f', 'lavfi', '-i', 'sine=frequency=437:duration=4:sample_rate=44100', '-ac', 2,
                '-c:a', 'libmp3lame', '-b:a', '320k', '-reservoir', 0, '-y', source)
            raw = source.read_bytes()
            index = Index(raw)
            changed = bytearray(raw)
            for frame in index.frames:
                start = frame['offset']
                block = raw[start:start + frame['size']]
                self.assertEqual(frame['reservoir'], 0)
                head = bytearray(block[:4])
                head[1] &= 254
                crc = 0xffff
                for byte in bytes(head[2:]) + block[4:4 + frame['side']]:
                    crc ^= byte << 8
                    for _ in range(8):
                        crc = ((crc << 1) ^ 0x8005 if crc & 0x8000 else crc << 1) & 0xffff
                # This 320k sine fixture has ample ancillary bytes. Replacing
                # two of them with the CRC leaves all audio unchanged.
                changed[start:start + frame['size']] = bytes(head) + crc.to_bytes(2, 'big') + block[4:-2]
            protected.write_bytes(changed)
            run('-err_detect', 'crccheck+explode', '-i', protected, '-f', 'null', '-')
            self.assertEqual(decode(source), decode(protected))
            crc_index = Index(changed)
            self.assertTrue(all(f['crc'] == 2 for f in crc_index.frames))
            # Select an extra conservative silent primer to exercise removing
            # its CRC while retaining the protected target frames intact.
            target = 1975
            selected = max(n for n, t in enumerate(crc_index.times) if t <= target)
            crc_index.frames.reservoirs[selected] = 100
            body, info = crc_index.fragment(target)
            self.assertGreater(info['primerFrames'], 0)
            fragment.write_bytes(body)
            run('-err_detect', 'crccheck+explode', '-i', fragment, '-f', 'null', '-')

    def test_reported_197945ms_target_on_real_long_cbr_vbr(self):
        with tempfile.TemporaryDirectory(prefix='yamusic197945-') as folder:
            for name, options in [('cbr', ['-b:a', '192k']), ('vbr', ['-q:a', '3'])]:
                source, fragment = Path(folder) / (name + '.mp3'), Path(folder) / (name + '-seek.mp3')
                run('-f', 'lavfi', '-i', 'anoisesrc=color=pink:duration=215:sample_rate=44100:seed=42',
                    '-ac', 2, '-c:a', 'libmp3lame', *options, '-y', source)
                body, info = Index(source.read_bytes()).fragment(197945)
                fragment.write_bytes(body)
                # Compare a 180ms probe one second into the fragment against
                # three original seconds. The normal gapless-start difference
                # is measured, not called an exact native clock verification.
                original, part = array.array('f'), array.array('f')
                original.frombytes(run('-i', source, '-ss', 197, '-t', 3, '-ac', 1, '-f', 'f32le', '-'))
                part.frombytes(run('-i', fragment, '-ss', 1, '-t', '0.18', '-ac', 1, '-f', 'f32le', '-'))
                at = round((info['offsetMs'] + 1000 - 197000) * 44.1)
                errors = []
                for delta in range(-1800, 1801):
                    begin = at + delta
                    if begin >= 0 and begin + len(part) < len(original):
                        error = sum((original[begin + n] - part[n]) ** 2 for n in range(0, len(part), 20))
                        errors.append((error, delta))
                error, delta = min(errors)
                self.assertLess(error, 1e-8)
                self.assertLess(abs(delta / 44.1), 50, 'report normal decoder delay rather than hiding a wrong section')
                self.assertLess(abs(info['audibleMs'] - 197945), info['frameMs'])

    def test_real_cbr_vbr_mpeg_versions_and_reservoir(self):
        with tempfile.TemporaryDirectory(prefix='yamusic-mp3-') as folder:
            for rate, channels, options in [(44100, 2, ['-b:a', '192k']), (48000, 2, ['-q:a', '3']),
                                            (22050, 1, ['-b:a', '48k']), (8000, 1, ['-b:a', '16k']), (24000, 2, ['-b:a', '8k'])]:
                with self.subTest(rate=rate):
                    source = Path(folder) / ('source-' + str(rate) + '.mp3')
                    run('-f', 'lavfi', '-i', 'anoisesrc=color=pink:duration=5:sample_rate=' + str(rate) + ':seed=42',
                        '-ac', channels, '-c:a', 'libmp3lame', *options, '-metadata', 'title=ID3 fixture', '-y', source)
                    original = source.read_bytes()
                    index = Index(original)
                    self.assertEqual(index.info()['sampleRate'], rate)
                    self.assertIn(index.tag, ('Info', 'Xing'))
                    whole = decode(source)
                    for target in (0, 1500, 4321, index.duration - 5):
                        fragment, info = index.fragment(target)
                        dest = Path(folder) / 'fragment.mp3'
                        dest.write_bytes(fragment)
                        part = decode(dest)
                        self.assertLessEqual(abs(info['audibleMs'] - target), info['frameMs'])
                        self.assertEqual(Index(fragment).info()['frames'], len(index.frames) - max(0, info['firstFrame'] - info['primerFrames']))
                        # Reference decoding skips original encoder/decoder delay;
                        # freshly made fragment deliberately has no old gapless tag.
                        # Find alignment once and require exact PCM after preroll.
                        if target == 1500:
                            compare = min(1000, len(part) // 4)
                            skip = round(info['prerollMs'] * rate / 1000) + compare
                            expected = round(info['audibleMs'] * rate / 1000) + compare
                            best = float('inf')
                            for delta in range(-1800, 1801):
                                at = expected + delta
                                if at < 0 or at + compare >= len(whole) or skip + compare >= len(part):
                                    continue
                                error = sum((part[skip + n] - whole[at + n]) ** 2 for n in range(0, compare, 4))
                                best = min(best, error)
                            self.assertLess(best, 1e-8, 'reservoir must decode the original samples, not damaged audio')
                    # ID3v2.4 footer, ID3v1 and VBRI metadata are not copied as audio.
                    first = header(original, 0)
                    self.assertIsNone(first)
                    data_start = index.frames[0]['offset']
                    raw = original[data_start:]
                    footer_tag = b'ID3\x04\x00\x10\x00\x00\x00\x00' + b'3DI\x04\x00\x10\x00\x00\x00\x00'
                    self.assertEqual(len(Index(footer_tag + raw + b'TAG' + bytes(125)).frames), len(index.frames))
                    info_frame = bytearray(original[original.find(b'\xff'):data_start])
                    if len(info_frame) >= 52 and header(info_frame, 0):
                        frame = header(info_frame, 0)
                        xing = 4 + frame['crc'] + frame['side']
                        info_frame[xing:xing + 4] = bytes(4)
                        info_frame[36:40] = b'VBRI'
                        self.assertEqual(Index(bytes(info_frame) + raw).tag, 'VBRI')
                    # Reserve enforced for fragments as well as full downloads.
                    stat = type('Stat', (), {'f_bavail': 1, 'f_frsize': 4096})()
                    with patch('mp3.os.statvfs', return_value=stat), self.assertRaises(MP3Error):
                        prepare(str(source), str(dest), 1234)
                    for corrupt in (b'ID3\x04\x00\x00\xff\x00\x00\x00', original[:-500], raw[:12]):
                        with self.assertRaises(MP3Error):
                            Index(corrupt)
                    with self.assertRaises(MP3Error):
                        index.fragment(float('nan'))


if __name__ == '__main__':
    unittest.main()
