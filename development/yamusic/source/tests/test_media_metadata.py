"""Native source/seek tags using generated media, never an account or song."""
import io
import mmap
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
import metadata_tags as tags
from media_metadata import enrich
from mp3 import Index, prepare
from provider import cover_url

FFMPEG = os.environ.get('FFMPEG', '/tmp/vkvideo-dev/ffmpeg')


def ffmpeg(*args):
    return subprocess.run([FFMPEG, '-hide_banner', '-nostdin', '-v', 'error', '-y', *map(str, args)],
                          check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=30).stdout


def read(path):
    with open(path, 'rb') as stream:
        return tags.read_tags(stream)


def audio(path):
    return Path(path).read_bytes()[read(path).audio_offset:]


def info(path):
    with open(path, 'rb') as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as mapped:
        return Index(mapped).info()


class Response(io.BytesIO):
    def __init__(self, data, mime, url):
        super().__init__(data)
        self.headers = {'Content-Type': mime, 'Content-Length': str(len(data))}
        self.url = url

    def geturl(self):
        return self.url


@unittest.skipUnless(Path(FFMPEG).is_file(), 'host ffmpeg required')
class NativeMetadataTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory(prefix='yamusic-metadata-test-')
        cls.root = Path(cls.temp.name)
        cls.original = cls.root / 'original.mp3'
        # TDRC cannot be losslessly imported by the bounded strict tag editor.
        ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=997:duration=12', '-ac', '2',
               '-c:a', 'libmp3lame', '-q:a', '4', '-id3v2_version', '4',
               '-metadata', 'date=2026', cls.original)
        cls.cover = ffmpeg('-f', 'lavfi', '-i', 'color=c=0x8050a0:s=120x120',
                           '-frames:v', '1', '-f', 'image2pipe', '-c:v', 'mjpeg', '-')

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def setUp(self):
        self.folder = self.root / self._testMethodName
        self.folder.mkdir()
        self.part, self.dest = self.folder / 'download.part', self.folder / 'audio.mp3'
        shutil.copyfile(self.original, self.part)

    def api(self, picture=None, mime='image/jpeg', failure=False, mismatch=False, redirect=False):
        test = self
        class API:
            def __init__(self):
                self.web = self
                self.headers = None

            def request(self, path, form, timeout):
                test.assertEqual(path, '/tracks')
                test.assertEqual(form, {'track-ids': '42'})
                test.assertEqual(timeout, 6)
                if failure:
                    raise OSError('fixture offline')
                return [{'id': 43 if mismatch else 42, 'title': 'Ёжик — песня',
                         'artists': [{'name': 'Исполнитель'}],
                         'albums': [{'title': 'Альбом', 'coverUri': 'avatars.yandex.net/test/%%'}]}]

            def open(self, url, headers, timeout):
                self.headers = headers
                test.assertEqual(timeout, 6)
                return Response(test.cover if picture is None else picture, mime,
                                'https://example.invalid/cover.jpg' if redirect else url)
        return API()

    def tagged(self, **kwargs):
        api = self.api(**kwargs)
        result = enrich(api, str(self.part), str(self.dest), '42', info(self.part)['durationMs'], cover_url)
        return api, result

    def test_verified_tags_cover_cyrillic_preserve_audio_and_pcm(self):
        api, result = self.tagged()
        self.assertTrue(result['tagsApplied'])
        self.assertTrue(result['coverEmbedded'])
        self.assertEqual(result['bytes'], self.dest.stat().st_size)
        meta = read(self.dest)
        self.assertEqual(meta.values()['TIT2'], 'Ёжик — песня')
        self.assertEqual(meta.values()['TPE1'], 'Исполнитель')
        self.assertEqual(meta.values()['TALB'], 'Альбом')
        self.assertEqual(meta.front_cover(), (self.cover, 'image/jpeg'))
        with open(self.original, 'rb') as stream:
            start = tags.leading_audio_offset(stream)
        self.assertEqual(audio(self.dest), self.original.read_bytes()[start:])
        self.assertEqual(api.headers, {'Accept': 'image/jpeg'}, 'OAuth must not reach CDN')
        def pcm(path):
            return ffmpeg('-i', path, '-map', '0:a:0', '-f', 'hash', '-hash', 'sha256', '-')
        self.assertEqual(pcm(self.original), pcm(self.dest))

    def test_tagging_retains_verified_fields_with_incomplete_artist_or_album(self):
        for artists, albums, expected_artist, expected_album in (
                (None, None, None, None),
                ([None, {'name': 'Артист'}], [None, {'title': 'Альбом'}], 'Артист', 'Альбом')):
            with self.subTest(artists=artists, albums=albums):
                api = self.api()
                api.request = lambda *a, **k: [{'id': 42, 'title': 'Трек', 'artists': artists, 'albums': albums}]
                result = enrich(api, str(self.part), str(self.dest), '42', info(self.part)['durationMs'], cover_url)
                self.assertTrue(result['tagsApplied'])
                fields = read(self.dest).values()
                self.assertEqual((fields.get('TIT2'), fields.get('TPE1'), fields.get('TALB')),
                                 ('Трек', expected_artist, expected_album))
                with self.original.open('rb') as original:
                    original.seek(tags.leading_audio_offset(original))
                    self.assertEqual(audio(self.dest), original.read())

    def test_seek_keeps_cover_but_uses_fragment_tlen_and_fresh_xing(self):
        self.tagged()
        fragment = self.folder / 'seek-1.mp3'
        result = prepare(str(self.dest), str(fragment), 5000)
        meta = read(fragment)
        self.assertEqual(meta.values()['TIT2'], 'Ёжик — песня')
        self.assertEqual(meta.front_cover(), (self.cover, 'image/jpeg'))
        self.assertLessEqual(abs(int(meta.values()['TLEN'])-result['durationMs']), .5)
        self.assertLess(result['durationMs'], result['totalMs'])
        with open(self.dest, 'rb') as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as mapped:
            expected, _ = Index(mapped).fragment(5000)
        self.assertEqual(audio(fragment), expected)
        ffmpeg('-i', fragment, '-f', 'null', '-')

    def test_offline_metadata_preserves_playable_original(self):
        _, result = self.tagged(failure=True)
        self.assertFalse(result['tagsApplied'])
        self.assertEqual(self.dest.read_bytes(), self.original.read_bytes())
        self.assertFalse(list(self.folder.glob('*.meta-*.part')))

    def test_wrong_track_id_cannot_tag_another_song(self):
        _, result = self.tagged(mismatch=True)
        self.assertFalse(result['tagsApplied'])
        self.assertEqual(self.dest.read_bytes(), self.original.read_bytes())

    def test_bad_cover_is_optional_and_does_not_break_tags_or_audio(self):
        for options in ({'picture': b'RIFF....WEBP', 'mime': 'image/webp'}, {'redirect': True}):
            with self.subTest(options=options):
                _, result = self.tagged(**options)
                self.assertTrue(result['tagsApplied'])
                self.assertFalse(result['coverEmbedded'])
                self.assertEqual(read(self.dest).values()['TIT2'], 'Ёжик — песня')
                self.assertEqual(read(self.dest).front_cover(), (None, None))
                self.assertGreater(len(audio(self.dest)), 1000)


if __name__ == '__main__':
    unittest.main()
