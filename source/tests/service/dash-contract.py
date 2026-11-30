import contextlib
import io
import json
import sys
import tempfile
import copy
from pathlib import Path
from unittest import mock
from urllib.parse import urlsplit

src = Path(sys.argv[1]).resolve()
sys.path[:0] = [str(src), str(src / 'ytdlp.pyz')]
import backend
import streaming
import vfetch
import yt_dlp
from yt_dlp.networking.common import Response

manifest = 'https://fixtures.invalid/playlist.mpd'
mpd = b'''<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static" mediaPresentationDuration="PT60S" minBufferTime="PT1S">
<Period duration="PT60S">
<AdaptationSet mimeType="video/mp4" codecs="avc1.4d401e"><Representation id="v1" height="360" width="640" bandwidth="200000" frameRate="25"><BaseURL>v.mp4</BaseURL><SegmentBase indexRange="48-100"><Initialization range="0-47"/></SegmentBase></Representation></AdaptationSet>
<AdaptationSet mimeType="audio/mp4" codecs="mp4a.40.2"><Representation id="a1" bandwidth="96000" audioSamplingRate="44100"><BaseURL>a.m4a</BaseURL><SegmentBase indexRange="48-100"><Initialization range="0-47"/></SegmentBase></Representation></AdaptationSet>
</Period></MPD>'''
class MemoryWeb:
    def read(self,url,**kwargs):
        assert url == manifest, 'unexpected test URL'
        return mpd, {}
seen = []
def fixture_http(self, req):
    origin = urlsplit(req.url)
    seen.append(origin.hostname)
    if origin.path == '/al_video.php' and origin.hostname in ('vk.com','vkvideo.ru'):
        body = json.dumps({'payload':['0', [None, '', {'mvData':{'title':'Fixture','duration':60}, 'player':{'params':[{'dash_sep':manifest}]}}]]}).encode()
        mime = 'application/json'
    elif req.url == manifest:
        body = mpd
        mime = 'application/dash+xml'
    else:
        raise AssertionError('unexpected test request')
    return Response(io.BytesIO(body),req.url,{'Content-Type':mime})

with tempfile.TemporaryDirectory() as temp:
    path = Path(temp)
    opaque = 'local000001'
    (path/'config.json').write_text('{}')
    (path/'library.json').write_text(json.dumps({opaque:{'url':'https://vkvideo.ru/video-1_1'}}))
    provider = backend.Provider({}, web=MemoryWeb())
    def site(*args,**kwargs):
        return {'items':[]}
    provider.site = site
    with mock.patch.object(yt_dlp.YoutubeDL, 'urlopen', fixture_http):
        info = provider.extract('https://vkvideo.ru/video-1_1')
        assert seen and not info.get('dash_manifest')
        assert len(info['formats']) == 2 and all(f['manifest_url'] == manifest for f in info['formats'])
        for candidate in (provider, mock.Mock(extract=lambda url: dict(dash_manifest=manifest))):
            with mock.patch.object(vfetch, 'Provider', return_value=candidate), mock.patch.object(vfetch, 'Web', return_value=MemoryWeb()), mock.patch.object(vfetch, 'fetch_dash') as fetch, contextlib.redirect_stdout(io.StringIO()):
                vfetch.main(['fetch','--config',str(path/'config.json'),'--library',str(path/'library.json'),'--height','360','--',opaque,str(path/'out')])
                video,audio = fetch.call_args.args[1]
                assert (video['height'],audio['codec']) == (360,'mp4a.40.2')
                assert json.loads((path/'out/meta.json').read_text())['height'] == 360
    oversized=mpd.replace(b'height="360"', b'height="1080"')
    protected=mpd.replace(b'<Representation id="v1"', b'<ContentProtection/><Representation id="v1"')
    for doc, message in [(oversized,'720p'), (protected,'H.264/AAC')]:
        with mock.patch.object(MemoryWeb,'read',return_value=(doc, {})):
            try:
                vfetch.select_streams(MemoryWeb(),info,720)
            except ValueError as e:
                assert message in str(e), e
            else:
                raise AssertionError('incompatible representation selected')
    for fields in [dict(protocol='m3u8_native'),dict(has_drm=True)]:
        incompatible=copy.deepcopy(info)
        for fmt in incompatible['formats']:
            fmt.update(fields)
        with mock.patch.object(MemoryWeb,'read',side_effect=AssertionError('unexpected probe')):
            try:
                vfetch.select_streams(MemoryWeb(),incompatible,360)
            except ValueError as e:
                assert 'DASH' in str(e)
            else:
                raise AssertionError('unsupported format selected')
    print('real bundled yt-dlp and primary API: H.264 360p + AAC selected; cache height saved; 1080p at 720p cap, DRM, and HLS rejected')
