import io
from pathlib import Path
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from streaming import Budget, CacheSpaceError, RangeReader, RESERVE, dash_streams, fetch_dash

GIB = 1 << 30
MIB = 1 << 20


class CacheBudget(unittest.TestCase):
    def streams(self, video=3*GIB, audio=128*MIB):
        return ({'bytes':video,'fps':30,'url':'https://cdn.invalid/video'},
                {'bytes':audio,'url':'https://cdn.invalid/audio'})

    def response(self, total):
        response=io.BytesIO(b'prefix-data'*100)
        response.status=206
        response.headers={'Content-Range':f'bytes 0-{total-1}/{total}','ETag':'"test"'}
        return response

    def test_large_manifest_and_http_stream_start_with_sufficient_disk(self):
        xml=f'''<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"><Period>
        <AdaptationSet mimeType="video/mp4"><Representation codecs="avc1" height="720">
        <BaseURL>https://cdn.invalid/v</BaseURL><SegmentBase/><SupplementalProperty schemeIdUri="urn:vk-video:dash:size-bytes" value="{3*GIB}"/>
        </Representation></AdaptationSet><AdaptationSet mimeType="audio/mp4"><Representation codecs="mp4a.40.2" bandwidth="128000">
        <BaseURL>https://cdn.invalid/a</BaseURL><SegmentBase/><SupplementalProperty schemeIdUri="urn:vk-video:dash:size-bytes" value="{128*MIB}"/>
        </Representation></AdaptationSet></Period></MPD>'''.encode()
        web=mock.Mock();web.read.return_value=(xml,{})
        streams=dash_streams(web,'https://vkvideo.ru/manifest.mpd',720)
        self.assertEqual(streams[0]['bytes'],3*GIB)
        with tempfile.TemporaryDirectory() as folder, mock.patch('streaming.shutil.disk_usage',return_value=SimpleNamespace(free=8*GIB)):
            budget=Budget(folder,streams,7200)
            web.open.return_value=self.response(3*GIB)
            reader=RangeReader(web,'https://cdn.invalid/v',budget=budget,stream='video')
            try:
                self.assertEqual(reader.read(6),b'prefix')
                self.assertEqual(reader.total,3*GIB)
                self.assertEqual(budget.used,6,'large declarations do not require downloading the full movie')
                budget.add(600*MIB);budget.add(600*MIB)
                self.assertGreater(budget.used,GIB,'the combined download has no fixed 1 GiB ceiling')
            finally:
                reader.close()

    def test_preflight_rejects_actual_disk_shortage_before_any_download(self):
        web=mock.Mock()
        with tempfile.TemporaryDirectory() as folder, mock.patch('streaming.shutil.disk_usage',return_value=SimpleNamespace(free=2*GIB)):
            with self.assertRaisesRegex(CacheSpaceError,'Недостаточно места.*доступно'):
                fetch_dash(web,self.streams(),folder,{'duration_s':7200},lambda **event:None)
            web.open.assert_not_called()

    def test_peak_budget_includes_source_prefix_and_final_audio(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch('streaming.shutil.disk_usage',return_value=SimpleNamespace(free=RESERVE+780*MIB)):
            with self.assertRaises(CacheSpaceError):
                Budget(folder,self.streams(500*MIB,100*MIB),3600)

    def test_real_http_length_is_rechecked_when_manifest_omits_size(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch('streaming.shutil.disk_usage',return_value=SimpleNamespace(free=2*GIB)):
            budget=Budget(folder,self.streams(0,0))
            web=mock.Mock();response=self.response(3*GIB);web.open.return_value=response
            reader=RangeReader(web,'https://cdn.invalid/v',budget=budget,stream='video')
            with self.assertRaises(CacheSpaceError):
                reader.read(8)
            self.assertTrue(response.closed)
            self.assertEqual(budget.used,0)

    def test_space_consumed_by_another_process_stops_before_next_write(self):
        with tempfile.TemporaryDirectory() as folder, mock.patch('streaming.shutil.disk_usage',return_value=SimpleNamespace(free=8*GIB)) as disk:
            budget=Budget(folder,self.streams())
            disk.return_value=SimpleNamespace(free=RESERVE+100)
            with self.assertRaisesRegex(CacheSpaceError,'резерв 512'):
                budget.check_free(101)
            disk.return_value=SimpleNamespace(free=RESERVE-1)
            with self.assertRaises(CacheSpaceError):
                budget.add(1)


if __name__=='__main__':
    unittest.main()
