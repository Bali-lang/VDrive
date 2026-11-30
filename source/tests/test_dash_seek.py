import io
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from dash_seek import index_entry
from mp4_core import boxes, fragment_samples, trak_info, HDR, REC
from streaming import dash_streams, fetch_dash


def readbox(data, name):
    return next((s, e) for t, s, e in boxes(data) if t == name)


def make_indexed(directory, ffmpeg, name):
    source = directory / (name + '.mp4')
    if name == 'audio':
        args = ['-f','lavfi','-i','sine=frequency=963:sample_rate=48000','-vn','-c:a','aac','-b:a','96k',
                '-frag_duration','2688000']
    else:
        args = ['-f','lavfi','-i','testsrc2=size=144x96:rate=10','-an','-c:v','libx264','-preset','ultrafast',
                '-bf','2','-g','30','-keyint_min','30','-sc_threshold','0']
    subprocess.run([ffmpeg,'-nostdin','-v','error',*args,'-t','125','-use_editlist','0','-movflags',
                    '+empty_moov+default_base_moof+frag_keyframe+global_sidx','-y',str(source)],check=True)
    data = bytearray(source.read_bytes())
    ix, end = readbox(data, b'sidx')
    after_clock = ix + 12 + (16 if data[ix] else 8)
    # FFmpeg emits SAP type 0 even for our closed-GOP IDR and independent AAC starts.
    # Verify actual video samples before marking these synthetic entries as SAP type 1, like VK.
    moov_start, moov_end = readbox(data,b'moov')
    tk = trak_info(data[moov_start-8:moov_end])
    count = 0
    for typ, start, stop in boxes(data):
        if typ != b'moof':
            continue
        first = next(fragment_samples(data[start-8:stop],0,tk['trex']))
        if name == 'video':
            offset, size, _, _, _, _ = first
            sample = memoryview(data)[start-8+offset:start-8+offset+size]
            nal_types=[]
            while sample:
                n=struct.unpack_from('>I',sample)[0]
                nal_types.append(sample[4]&31)
                sample=sample[4+n:]
            assert 5 in nal_types
        count += 1
    assert count == struct.unpack_from('>H',data,after_clock+2)[0]
    for pos in range(after_clock+12,end,12):
        assert struct.unpack_from('>I',data,pos)[0] in (0x80000000,0x90000000)
        struct.pack_into('>I',data,pos,0x90000000)
    source.write_bytes(data)
    return data, ix - 8, end


class Response(io.BytesIO):
    def __init__(self,data,offset,validator):
        super().__init__(data[offset:]); self.status=206
        self.headers={'Content-Range':f'bytes {offset}-{len(data)-1}/{len(data)}', 'Content-Length':str(len(data)-offset)}
        if validator:
            self.headers['ETag']=validator


class CDN:
    def __init__(self,media,manifest,validator='"one"'):
        self.media,self.manifest,self.validator=media,manifest,validator
        self.requests=[]

    def read(self,*args,**kwargs):
        return self.manifest,{}

    def open(self,url,headers,timeout):
        offset=int(re.fullmatch(r'bytes=(\d+)-',headers['Range'])[1]);name=url.rsplit('/',1)[1]
        self.requests.append((name,offset,headers.get('If-Range')))
        return Response(self.media[name],offset,self.validator)


class IndexMetadata(unittest.TestCase):
    def test_v0_offset_ept_pto_and_nested_reference(self):
        # 7200 / 90000 = 80ms EPT; a presentationTimeOffset of 80ms maps the first SAP to t=0.
        from fractions import Fraction
        body = struct.pack('>IIIIIHH', 0, 1, 90000, 7200, 29, 0, 2)
        body += struct.pack('>IIIIII', 4096, 540000, 0x90000000, 6001, 540000, 0x90000000)
        index = struct.pack('>I4s', 8 + len(body), b'sidx') + body
        expected = 100 + len(index) + 29 + 4096
        self.assertEqual(index_entry(index,100,20000,6500,Fraction(8,100)), (expected,6000))
        nested = bytearray(index)
        struct.pack_into('>I',nested,len(index)-12,0x80000001)
        with self.assertRaises(ValueError):
            index_entry(nested,100,20000,6500,Fraction(8,100))


@unittest.skipUnless(os.environ.get('FFMPEG'),'Set FFMPEG for real synthetic fMP4 integration')
class IndexedPlayback(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.temp=tempfile.TemporaryDirectory();cls.root=Path(cls.temp.name);cls.ffmpeg=os.environ['FFMPEG']
        parts=[];cls.media={}
        for name,codec,more in [('audio','mp4a.40.2',''),('video','avc1.4D401E','height="96"')]:
            blob,start,end=make_indexed(cls.root,cls.ffmpeg,name);cls.media[name]=blob
            parts.append(f'<AdaptationSet mimeType="{name}/mp4"><Representation codecs="{codec}" {more} bandwidth="96000">'
                         f'<BaseURL>{name}</BaseURL><SegmentBase indexRange="{start}-{end-1}"><Initialization range="0-{start-1}"/>'
                         '</SegmentBase></Representation></AdaptationSet>')
        cls.manifest=('<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"><Period>'+''.join(parts)+'</Period></MPD>').encode()

    @classmethod
    def tearDownClass(cls):
        cls.temp.cleanup()

    def fetch(self,folder,target,validator='"one"',head_ms=12000):
        out=self.root/folder;out.mkdir();web=CDN(self.media,self.manifest,validator);events=[]
        streams=dash_streams(web,'https://cdn.invalid/index.mpd',480)
        fetch_dash(web,streams,out,{'duration_s':125,'title':'tone'},lambda **kw:events.append(kw),
                   head_ms=head_ms,resume_ms=target,window=True)
        return out,web.requests,events

    def digest(self,media,at,kind):
        args=['-i',str(media),'-ss',str(at)]
        if kind=='video':
            args+=['-frames:v','1','-an','-c:v','rawvideo','-threads','1']
        else:
            args+=['-t','0.3','-vn','-c:a','pcm_s16le']
        return subprocess.check_output([self.ffmpeg,'-nostdin','-v','error','-xerror',*args,'-f','hash','-hash','sha256','-'])

    def test_distant_seek_uses_two_nonzero_offsets_and_preserves_target_audio_and_video(self):
        target=71300
        out,requests,events=self.fetch('far',target)
        event=events[0];a=event['audioOriginMs'];v=event['videoOriginMs']
        self.assertTrue(event['indexed']);self.assertNotEqual(a,v)
        self.assertTrue(64000<a<=target and 64000<v<=target,(a,v))
        self.assertEqual(sorted(name for name,pos,tag in requests if pos>30000 and tag=='"one"'),['audio','video'])
        records=(out/'index.bin').read_bytes();first=REC.unpack_from(records,HDR.size)[0]
        self.assertGreaterEqual(first,v);self.assertLess(first,v+500)
        self.assertEqual(self.digest(self.root/'audio.mp4',target/1000,'audio'),self.digest(out/'audio.m4a',(target-a)/1000,'audio'))
        # Raw Annex-B elementary input lacks timestamps. Compare the two decoded elementary streams on the same origin policy.
        sequential,_,_=self.fetch('full-video',0)
        seq_origin=struct.unpack_from('<I',(sequential/'index.bin').read_bytes(),HDR.size)[0]
        self.assertEqual(self.digest(sequential/'video.h264',(target - seq_origin)/1000,'video'),
                         self.digest(out/'video.h264',(target-v)/1000,'video'))
        head_times=[m['ms'] for m in events if m['ev']=='audio_head']
        self.assertTrue(head_times and head_times[0]>target+12000-1)
        self.assertEqual(events[-1]['ev'],'done')

    def test_bad_validator_falls_back_and_publishes_growing_complete_heads(self):
        _,requests,events=self.fetch('fallback',0,validator='W/"weak"')
        self.assertFalse(events[0]['indexed']);self.assertEqual(events[0]['audioOriginMs'],0)
        self.assertFalse(any(offset for _,offset,_ in requests))
        ends=[e['ms'] for e in events if e['ev']=='audio_head']
        self.assertGreater(len(ends),1)
        for left,right in zip(ends,ends[1:]):self.assertGreaterEqual(right,left*2)


if __name__=='__main__':
    unittest.main()
