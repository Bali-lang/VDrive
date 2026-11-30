"""Exercise the shipping remux executable and actual MGYI / M4A data over several windows."""
import os
import struct
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
svc=Path(__file__).resolve().parents[1]/'service'
sys.path.insert(0,str(svc))
from live_windows import Windows
from mp4_core import HDR,REC

class Prepared(unittest.TestCase):
    def test_boundaries(self):
        host=os.environ.get('FFMPEG','ffmpeg')
        remux=os.environ.get('LIVE_REMUX') or str(svc/'live-remux')
        with tempfile.TemporaryDirectory() as temp:
            p=Path(temp); media=p/'o'; media.mkdir()
            def ff(args):
                return subprocess.check_output([host,'-nostdin','-v','error','-xerror']+args)
            ff(['-f','lavfi','-i','testsrc2=size=320x180:rate=25','-f','lavfi','-i',
                'sine=frequency=440:sample_rate=48000','-t','12','-c:v','libx264','-pix_fmt','yuv420p',
                '-g','50','-sc_threshold','0','-c:a','aac','-ac','2','-f','segment','-segment_time','2',
                '-segment_format','mpegts',str(p/'s%d.ts')])
            events=[];w=Windows(media,remux,window_seconds=4,emit=lambda **v:events.append(v))
            w.title='Эфир VK';w.artist='Канал'
            input_files=sorted(p.glob('*.ts'))
            self.assertEqual(len(input_files),6)
            for i,f in enumerate(input_files):
                w.segment(f.read_bytes(),2.0,300+i,2)
                if i==3:
                    self.assertEqual((media/'index.m3u8').read_text().count('#EXTINF'),3)
                    (media/'playlist.go').touch()
            w.finish()
            self.assertEqual([e['part'] for e in events if e['ev']=='ready'],[0,1,2])
            self.assertEqual((media/'index.m3u8').read_text().count('#EXTINF'),6)
            self.assertIn('ENDLIST',(media/'index.m3u8').read_text())
            frames=0
            for num in range(3):
                directory=media/('w%d'%num)
                idx=(directory/'index.bin').read_bytes();magic,_,_,_,_,_,count=HDR.unpack_from(idx)
                self.assertEqual(magic,b'MGYI');self.assertEqual(count,100);frames+=count
                self.assertEqual(len(idx),HDR.size+count*REC.size)
                self.assertLess(min(r[0] for r in REC.iter_unpack(idx[HDR.size:])),150)
                ff(['-f','h264','-i',str(directory/'video.h264'),'-f','null','-'])
                ff(['-i',str(directory/'audio.m4a'),'-f','null','-'])
                self.assertIn('Эфир VK'.encode(),(directory/'audio.m4a').read_bytes())
            self.assertEqual(frames,300)
            def aac(f):return ff(['-i',str(f),'-map','0:a:0','-c','copy','-f','adts','-'])
            # The M4A transitions retain every encoded AAC access unit exactly once.
            self.assertEqual(b''.join(aac(p) for p in input_files),b''.join(aac(media/('w%d'%n)/'audio.m4a') for n in range(3)))
if __name__=='__main__':unittest.main()
