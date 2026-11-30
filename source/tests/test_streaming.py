import io
import json
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import threading
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from streaming import RangeReader, dash_streams, fetch_dash


class Response(io.BytesIO):
    def __init__(self, data, start, total, fail_after=None, status=206, etag='"one"'):
        super().__init__(data)
        self.status = status
        self.headers = {'Content-Range': f'bytes {start}-{total-1}/{total}', 'Content-Length': str(len(data)), 'ETag': etag}
        self.fail_after = fail_after

    def read(self, count):
        if self.fail_after is not None:
            if self.tell() >= self.fail_after:
                raise OSError('CDN connection cut')
            count = min(count, self.fail_after - self.tell())
        return super().read(count)


class Resume(unittest.TestCase):
    def test_empty_fragment_preserves_explicit_decode_time(self):
        from mp4_core import box, full, parse_moof
        data = box(b'moof', box(b'traf', full(b'tfhd', 0, struct.pack('>I', 1)),
                                full(b'tfdt', 0, struct.pack('>I', 98765))))
        self.assertEqual(parse_moof(data, 123, (0, 0, 0)), ([], 98765))

    def test_missing_dash_never_falls_back_to_downloading_the_whole_movie(self):
        from library import reference, player_key
        from vfetch import main
        with tempfile.TemporaryDirectory() as directory:
            folder = Path(directory)
            item = reference('https://vkvideo.ru/video-5_123')
            item['id'] = player_key(item['vk_id'])
            (folder/'library.json').write_text(json.dumps({item['id']:item}))
            (folder/'config.json').write_text('{}')
            with mock.patch('vfetch.Provider') as provider, mock.patch('vfetch.emit'), mock.patch('transport.Web.open') as network:
                provider.return_value.extract.return_value = {'title':'MP4 only','duration':90,
                    'formats':[{'url':'https://cdn.invalid/full-movie.mp4','ext':'mp4','height':480,'vcodec':'avc1','acodec':'mp4a.40.2'}]}
                with self.assertRaisesRegex(ValueError, 'поток DASH'):
                    main(['--config',str(folder/'config.json'),'--library',str(folder/'library.json'),
                          'fetch',item['id'],str(folder/'out')])
                network.assert_not_called()

    def test_dash_quality_and_audio_selection_ignore_hevc_and_opus(self):
        class Web:
            def read(self, url, headers, limit):
                return b'''<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><BaseURL>https://cdn.invalid/media/</BaseURL><Period>
                <AdaptationSet mimeType="video/mp4">
                <Representation codecs="avc1.4D401E" height="426" bandwidth="1000"><BaseURL>v480.mp4</BaseURL><SegmentBase/></Representation>
                <Representation codecs="avc1.64001F" height="640" bandwidth="2000"><BaseURL>v720.mp4</BaseURL><SegmentBase/></Representation>
                <Representation codecs="hvc1" height="480" bandwidth="1000"><BaseURL>hevc.mp4</BaseURL><SegmentBase/></Representation>
                </AdaptationSet><AdaptationSet mimeType="audio/mp4">
                <Representation codecs="mp4a.40.2" bandwidth="128000"><BaseURL>a128.mp4</BaseURL><SegmentBase/></Representation>
                <Representation codecs="mp4a.40.2" bandwidth="265000"><BaseURL>a265.mp4</BaseURL><SegmentBase/></Representation>
                <Representation codecs="opus" bandwidth="128000"><BaseURL>opus.mp4</BaseURL><SegmentBase/></Representation>
                </AdaptationSet></Period></MPD>''', {}
        video, audio = dash_streams(Web(), 'https://vkvideo.ru/index.mpd', 480)
        self.assertEqual(video['url'], 'https://cdn.invalid/media/v480.mp4')
        self.assertEqual(audio['url'], 'https://cdn.invalid/media/a128.mp4')
        self.assertEqual(dash_streams(Web(), 'https://vkvideo.ru/index.mpd', 720)[0]['height'], 640)

    def test_disconnect_resumes_at_exact_offset_without_duplicate_bytes(self):
        calls = []
        payload = b'0123456789abcdef'
        class Web:
            def open(self, url, headers, timeout):
                calls.append(headers)
                return Response(payload if len(calls) == 1 else payload[5:], 0 if len(calls) == 1 else 5,
                                len(payload), fail_after=5 if len(calls) == 1 else None)
        reader = RangeReader(Web(), 'https://cdn.invalid/video')
        try:
            self.assertEqual(reader.read(len(payload)), payload)
            self.assertEqual(reader.read(8), b'')
            self.assertEqual(calls[1]['Range'], 'bytes=5-')
            self.assertEqual(calls[1]['If-Range'], '"one"')
        finally:
            reader.close()

    def test_server_cannot_ignore_range_after_a_disconnect(self):
        calls = []
        class Web:
            def open(self, url, headers, timeout):
                calls.append(headers)
                return Response(b'0123456789', 0, 10, fail_after=5 if len(calls)==1 else None,
                                status=206 if len(calls)==1 else 200)
        reader = RangeReader(Web(), 'https://cdn.invalid/video')
        try:
            with self.assertRaisesRegex(ValueError, 'продолжение'):
                reader.read(10)
        finally:
            reader.close()

    def test_changed_etag_cannot_splice_two_different_streams(self):
        calls = []
        class Web:
            def open(self, url, headers, timeout):
                calls.append(headers)
                return Response(b'0123456789' if len(calls)==1 else b'56789', 0 if len(calls)==1 else 5, 10,
                                fail_after=5 if len(calls)==1 else None, etag='"one"' if len(calls)==1 else '"two"')
        reader = RangeReader(Web(), 'https://cdn.invalid/video')
        try:
            with self.assertRaisesRegex(ValueError, 'изменил поток'):
                reader.read(10)
        finally:
            reader.close()


class AudioHeadPolicy(unittest.TestCase):
    def test_ordinary_audio_uses_download_rate_and_fast_start_remains_bounded(self):
        from streaming import adaptive_head
        target, wait = adaptive_head(31000, 14000000, 180000, 2.5, 30000)
        self.assertAlmostEqual(target, 1500 * 14000000 / 180000)
        self.assertGreater(wait, 0)
        self.assertLessEqual(wait, 600)
        self.assertEqual(adaptive_head(65000, 600000, 600000, 1.0, 30000), (60000, 0))
        target, wait = adaptive_head(31000, 180000000, 35000, 10.0, 30000)
        self.assertGreater(target, 3600000)
        self.assertEqual(wait, 600)


@unittest.skipUnless(os.environ.get('FFMPEG'), 'Set FFMPEG for streaming integration tests')
class Streaming(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        from stream_fixture import prepare
        cls.temp = tempfile.TemporaryDirectory()
        cls.source = Path(cls.temp.name) / 'source'
        prepare(cls.source, os.environ['FFMPEG'])

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def test_audio_prefix_is_converted_once_at_the_start_threshold(self):
        import streaming
        from stream_fixture import Fixture
        from mp4_core import flatten_m4a
        fixture = Fixture(self.source)
        fixture.gate.set()
        writes, events = [], []
        def counted(*args, **kwargs):
            result = flatten_m4a(*args, **kwargs)
            if kwargs.get('limit') is not None and result:
                writes.append(result)
            return result
        try:
            with tempfile.TemporaryDirectory() as out, mock.patch.object(streaming, 'flatten_m4a', counted):
                streams = dash_streams(fixture.web, 'https://cdn.invalid/index.mpd', 480)
                fetch_dash(fixture.web, streams, out, {'duration_s':90}, lambda **e: events.append(e), head_ms=60000)
            head = next(e for e in events if e['ev']=='audio_head')
            self.assertGreaterEqual(head['ms'], 60000)
            self.assertEqual(writes, [(head['bytes'], head['ms'])])
        finally:
            fixture.close()

    def test_incremental_clock_matches_actual_fragment_durations(self):
        from streaming import AudioPrefixClock
        from mp4_core import flatten_m4a
        audio = self.source/'audio.mp4'
        with audio.open('rb') as src, tempfile.TemporaryDirectory() as tmp:
            clock = AudioPrefixClock()
            for limit in range(130000, audio.stat().st_size, 123457):
                actual = flatten_m4a(audio, Path(tmp)/'reference.m4a', limit=limit)
                self.assertEqual(clock.read_ms(src.fileno(), limit), actual[1])

    def test_audio_conversion_checks_space_before_each_write_and_plain_copy(self):
        from mp4_core import flatten_m4a
        from streaming import CacheSpaceError
        folder=Path(self.temp.name)
        for source,target in [(self.source/'audio.mp4',folder/'limited-audio.m4a'),
                              (folder/'complete-audio.m4a',folder/'limited-copy.m4a')]:
            if not source.exists():
                flatten_m4a(str(self.source/'audio.mp4'),str(source))
            remaining=128*1024
            def check(count):
                nonlocal remaining
                if count>remaining:
                    raise CacheSpaceError('fixture disk full')
                remaining-=count
            with self.assertRaisesRegex(CacheSpaceError,'fixture disk full'):
                flatten_m4a(str(source),str(target),check_space=check)
            self.assertLessEqual(target.stat().st_size,128*1024)

    def test_video_demux_checks_space_before_writing_fragments(self):
        from mp4_core import demux_video
        from streaming import CacheSpaceError
        output=Path(self.temp.name)/'limited-video';output.mkdir()
        remaining=64*1024
        def check(count):
            nonlocal remaining
            if count>remaining:
                raise CacheSpaceError('fixture disk full')
            remaining-=count
        with (self.source/'video.mp4').open('rb') as source, self.assertRaises(CacheSpaceError):
            demux_video(source,str(output),90,lambda *args:None,check_space=check)
        self.assertFalse((output/'video.h264').exists())
        self.assertLessEqual(sum(file.stat().st_size for file in output.iterdir()),64*1024+32)

    def test_playable_prefix_and_growing_index_before_server_releases_tail(self):
        from stream_fixture import Fixture
        fixture = Fixture(self.source)
        output = Path(self.temp.name) / 'output'
        output.mkdir()
        events, errors, ready = [], [], threading.Event()

        def emit(**event):
            events.append(event)
            if any(e['ev']=='audio_head' for e in events) and any(e['ev']=='video' and e['ms'] >= 6000 for e in events):
                ready.set()

        def fetch():
            try:
                streams = dash_streams(fixture.web, 'https://cdn.invalid/index.mpd', 480)
                fetch_dash(fixture.web, streams, str(output), {'duration_s':90,'title':'Test','channel':'Test'}, emit)
            except Exception as exc:
                errors.append(exc)
                ready.set()

        thread = threading.Thread(target=fetch, daemon=True)
        thread.start()
        try:
            self.assertTrue(ready.wait(12), 'player must become ready while the server is withholding the tail')
            self.assertEqual(errors, [])
            self.assertTrue(thread.is_alive())
            self.assertFalse(fixture.gate.is_set())
            self.assertFalse((output/'video.h264').exists())
            self.assertFalse((output/'audio.m4a').exists())
            self.assertTrue((output/'audio.head.m4a').exists())
            index = (output/'index.bin').read_bytes()
            count = struct.unpack_from('<I', index, 16)[0]
            self.assertGreater(count, 0)
            self.assertEqual(len(index), 32+17*count)
            last = struct.unpack_from('<IQIB', index, 32+17*(count-1))
            self.assertGreaterEqual((output/'video.h264.part').stat().st_size, last[1]+last[2])
            # The head is a complete decodable file, not a truncated movie.
            ff = os.environ['FFMPEG']
            head = subprocess.run([ff,'-v','error','-i',str(output/'audio.head.m4a'),'-f','s16le','-'],
                                  check=True,capture_output=True,timeout=15).stdout
            self.assertGreater(len(head), 44100*2*25)
            fixture.gate.set()
            thread.join(15)
            self.assertFalse(thread.is_alive())
            self.assertEqual(errors, [])
            self.assertEqual(events[-1]['ev'], 'done')
            self.assertFalse((output/'video.h264.part').exists())
            for name in ['audio.m4a','video.h264']:
                subprocess.run([ff,'-v','error','-i',str(output/name),'-f','null','-'],check=True,capture_output=True,timeout=20)
            full = subprocess.run([ff,'-v','error','-i',str(output/'audio.m4a'),'-f','s16le','-'],
                                  check=True,capture_output=True,timeout=15).stdout
            self.assertEqual(head, full[:len(head)], 'head and full share the identical audio timeline')
        finally:
            fixture.close()
            thread.join(15)


if __name__ == '__main__':
    unittest.main()
