import os
import subprocess
import sys
import tempfile
import threading
import unittest
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parents[1]/'service'))
from pcm_codec import Decoder

class PCMCodec(unittest.TestCase):
    def test_growing_seek_preserves_resampler_phase_without_waiting_for_tail(self):
        with tempfile.TemporaryDirectory() as folder:
            root=Path(folder);full=root/'full.mp3';growing=root/'growing.mp3'
            subprocess.run([os.environ.get('FFMPEG','/tmp/vkvideo-dev/ffmpeg'),'-v','error','-f','lavfi','-i',
                            'sine=frequency=921:sample_rate=44100:duration=10','-ac','2','-c:a','libmp3lame','-b:a','320k',str(full)],check=True)
            d=Decoder(str(full));d.start();pcm=bytearray()
            while True:
                block=d.read(4096)
                if not block:break
                pcm.extend(block)
            d.close()
            self.assertEqual(len(pcm),48000*10*4)
            growing.write_bytes(full.read_bytes()[:196608]);result=[];errors=[]
            d=Decoder(str(growing),str(growing)+'.done',str(growing)+'.error',137)
            def decode():
                try:d.start();result.append(d.read(24000))
                except Exception as error:errors.append(error)
            thread=threading.Thread(target=decode);thread.start();thread.join(2)
            try:
                self.assertFalse(thread.is_alive(),'seek to buffered audio must not scan the undownloaded tail')
                self.assertFalse(errors)
                self.assertEqual(result[0],pcm[137*48*4:(137*48+24000)*4])
            finally:
                d.cancel();thread.join(2);d.close()

if __name__=='__main__':unittest.main()
