import io
import bisect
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
from adaptive_video import AdaptiveVideo, BandwidthChoice
from dash_seek import open_suffix
from mp4_core import boxes, demux_video, HDR, REC
from streaming import Budget, RangeReader
from test_dash_seek import make_indexed


@unittest.skipUnless(os.environ.get('FFMPEG'), 'Set FFMPEG for real adaptive MP4 checks')
class Adaptive(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp = tempfile.TemporaryDirectory()
        cls.root = Path(cls.temp.name)
        cls.media, cls.streams = {}, []
        run = subprocess.run
        for label, dimensions, bandwidth in [('low','96x64',180000),('high','144x96',700000)]:
            folder = cls.root / label
            folder.mkdir()
            def adjusted(args, **kwargs):
                args = [x.replace('size=144x96:rate=10', 'size='+dimensions+':rate=10') if isinstance(x,str) else x for x in args]
                args[args.index('-t')+1] = '48'
                return run(args, **kwargs)
            with mock.patch('test_dash_seek.subprocess.run', side_effect=adjusted):
                data, first, end = make_indexed(folder, os.environ['FFMPEG'], 'video')
            url = 'https://cdn.invalid/'+label+'.mp4'
            cls.media[url] = bytes(data)
            cls.streams.append(dict(url=url, bytes=len(data), height=int(dimensions.split('x')[1]), fps=10,
                                    bandwidth=bandwidth, seek_index=dict(init=f'0-{first-1}',index=f'{first}-{end-1}',pto='0',timescale='1')))

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def run_video(self, suffix=0, mismatch=False):
        tick, requests, events = [0.], [], []
        media = dict(self.media)
        if mismatch:
            # A changed timeline cannot be spliced into the current representation.
            high = self.streams[1]
            data = bytearray(media[high['url']])
            first = int(high['seek_index']['index'].split('-')[0])
            scale = struct.unpack_from('>I',data,first+16)[0]
            struct.pack_into('>I',data,first+20,scale)
            media[high['url']] = bytes(data)
        class Response(io.BytesIO):
            def __init__(self, data, at):
                super().__init__(data[at:])
                self.at=at
                self.boundaries=[s-8 for kind,s,e in boxes(data) if kind==b'moof']
                self.status=206
                self.headers={'Content-Range':f'bytes {at}-{len(data)-1}/{len(data)}','ETag':'"stable"'}
            def read(self, count):
                segment=bisect.bisect_right(self.boundaries,self.at+self.tell())-1
                part=super().read(count)
                # A deterministic connection that becomes slow, then recovers.
                rate=90000 if 5<=segment<9 else 3000000
                tick[0] += max(.001, len(part)*8/rate)
                return part
        class Web:
            def open(self,url,headers,timeout):
                at=int(headers['Range'].split('=')[1].split('-')[0]);requests.append((url,at))
                return Response(media[url],at)
        video=dict(self.streams[0],variants=self.streams)
        with tempfile.TemporaryDirectory() as directory:
            folder=Path(directory)
            source=RangeReader(Web(),video['url'])
            first=open_suffix(source,video['seek_index'],suffix)
            budget=Budget(folder,(video,dict(bytes=0)),48,reserve=0)
            with mock.patch('adaptive_video.time.monotonic', side_effect=lambda:tick[0]):
                reader=AdaptiveVideo(Web(),video,first,{},threading.Event(),budget,lambda **v:events.append(v))
                try:
                    count,size,last=demux_video(reader,folder,48,lambda *v:None,origin_ms=first.origin_ms)
                finally:
                    reader.close()
            raw=(folder/'index.bin').read_bytes()
            rows=list(struct.iter_unpack(REC.format,raw[HDR.size:]))
            # All frame times survive every representation switch, without repeats or missing frames.
            expected_start=first.origin_ms
            # FFmpeg's two B-frame reorder ticks put this source at 200..48100ms.
            self.assertEqual(sorted(r[0] for r in rows),list(range(expected_start,48200,100)))
            self.assertEqual(count,len(rows));self.assertEqual(size,(folder/'video.h264').stat().st_size)
            decoded=subprocess.run([os.environ['FFMPEG'],'-nostdin','-v','error','-i',str(folder/'video.h264'),
                                    '-f','null','-'],stdout=subprocess.PIPE,stderr=subprocess.PIPE)
            self.assertEqual(decoded.returncode,0,decoded.stderr.decode())
            return events,requests,rows

    def test_real_video_switches_down_and_up_without_resetting_timeline(self):
        events,requests,rows=self.run_video()
        heights=[r['height'] for r in events]
        self.assertGreaterEqual(len(heights),4,heights)
        self.assertEqual(heights[:4],[64,96,64,96])
        self.assertTrue(all(r['adaptive'] for r in events))

    def test_distant_seek_keeps_absolute_frame_positions(self):
        events,requests,rows=self.run_video(23000)
        self.assertGreater(rows[0][0],20000)
        self.assertTrue(any(at>20000 for _,at in requests))

    def test_incompatible_timeline_is_never_mixed(self):
        events,requests,rows=self.run_video(mismatch=True)
        self.assertEqual([v['height'] for v in events],[64])
        self.assertFalse(events[0]['adaptive'])


if __name__=='__main__':
    unittest.main()
