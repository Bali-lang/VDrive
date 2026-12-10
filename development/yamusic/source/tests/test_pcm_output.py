import importlib.util
import struct
import unittest
from pathlib import Path
from unittest.mock import Mock,patch
spec=importlib.util.spec_from_file_location('output_engine',Path(__file__).resolve().parents[1]/'service/pcm_engine.py')
engine=importlib.util.module_from_spec(spec);spec.loader.exec_module(engine)
class Output(unittest.TestCase):
 def test_oap_combined_sink_uses_eight_channels_and_keeps_frame_clock(self):
  lib=Mock()
  for name in ('open','set_params','close'):getattr(lib,'snd_pcm_'+name).return_value=0
  lib.snd_pcm_writei.return_value=1
  with patch.object(engine.ctypes,'CDLL',return_value=lib):
   sink=engine.AlsaSink(engine.DEFAULT_SINK.partition(':')[2]);self.assertEqual(sink.channels,8)
   self.assertEqual(lib.snd_pcm_set_params.call_args.args[3],8)
   self.assertEqual(sink.write(struct.pack('<hhhh',100,-200,300,-400)),1)
   handle,data,frames=lib.snd_pcm_writei.call_args.args
   self.assertEqual(frames,2)
   self.assertEqual(struct.unpack('<16h',data),(100,-200)*4+(300,-400)*4)
   self.assertNotIn('CarLife',engine.DEFAULT_SINK)
if __name__=='__main__':unittest.main()
