import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import threading
import unittest
import urllib.request
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

sys.path.insert(0,str(Path(__file__).resolve().parents[1] / 'service'))
import vk_live_fetch as live


class Loopback:
    def open(self, url, headers, timeout):
        return urllib.request.urlopen(urllib.request.Request(url,headers=headers),timeout=timeout)


class FetchTests(unittest.TestCase):
    def test_error_record_keeps_status_without_request_secrets(self):
        errors = [
            urllib.error.HTTPError('https://cdn.test/secret-signature?token=private', 403,
                                   'secret-signature', None, None),
            urllib.error.URLError(TimeoutError('secret-signature')),
            RuntimeError('token=private secret-signature'),
        ]
        records = [live.error_event(error) for error in errors]
        self.assertEqual(records[0]['http'], 403)
        self.assertIn('HTTP 403', records[0]['message'])
        self.assertEqual(records[1]['reason'], 'TimeoutError')
        self.assertEqual(records[2]['exception'], 'RuntimeError')
        for record in records:
            self.assertEqual(record['ev'], 'error')
            self.assertNotIn('secret-signature', json.dumps(record))
            self.assertNotIn('private', json.dumps(record))
            self.assertNotIn('https://', json.dumps(record))

    def test_worker_cli_with_playback_cursor(self):
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            script = folder / 'vk_live_fetch.py'
            shutil.copyfile(live.__file__, script)
            shutil.copyfile(Path(live.__file__).with_name('live_windows.py'), folder / 'live_windows.py')
            shutil.copyfile(Path(live.__file__).with_name('mp4_core.py'), folder / 'mp4_core.py')
            (folder / 'config.json').write_text('{}')
            (folder / 'backend.py').write_text(
                "class Provider:\n"
                "    web = None\n"
                "    def __init__(self, config): pass\n"
                "    def site(self, method, args):\n"
                "        assert method == 'video.get' and args == {'videos':'-1_2'}\n"
                "        return {'items':[{'live_status':'upcoming'}]}\n")
            cmd = [sys.executable, '-I', str(script), str(folder / 'config.json'), '-1_2',
                   '480', str(folder), 'VK-Ride-' + 'a' * 32]
            def message(args):
                result = subprocess.run(cmd + args, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
                self.assertEqual(result.returncode, 1)
                event = json.loads(result.stdout)
                self.assertEqual(event['ev'], 'error')
                self.assertEqual(event['exception'], 'LiveError')
                self.assertEqual(event['message'], result.stderr.decode().strip())
                return result.stderr.decode().strip()
            self.assertEqual(message(['--playback-cursor']), 'Трансляция ещё не началась')
            self.assertEqual(message([]), 'Трансляция ещё не началась')
            self.assertEqual(message(['--wrong']), 'Некорректные параметры эфира')
            self.assertEqual(message(['--playback-cursor', 'extra']), 'Некорректные параметры эфира')

    def test_variant_selection_and_encryption(self):
        lines = ['#EXTM3U','#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="a",URI="audio.m3u8"',
                 '#EXT-X-STREAM-INF:RESOLUTION=1280x720,AUDIO="a"', 'separate',
                 '#EXT-X-STREAM-INF:RESOLUTION=1280x720,CODECS="hvc1,mp4a.40.2"', 'hevc',
                 '#EXT-X-STREAM-INF:RESOLUTION=854x480,CODECS="avc1.42e01f,mp4a.40.2"', '480',
                 '#EXT-X-STREAM-INF:RESOLUTION=640x360', '360']
        self.assertEqual(live.variants(lines,'https://example.test/v/master',480),
                         ['https://example.test/v/480','https://example.test/v/360'])
        with self.assertRaisesRegex(live.LiveError,'Шифрование'):
            live.segment_window(['#EXT-X-KEY:METHOD=AES-128'], 'https://example.test')

    def test_states(self):
        with self.assertRaisesRegex(live.LiveError,'не началась'):
            live.live_info(dict(type='live',live_status='waiting'))
        self.assertIsNone(live.live_info(dict(type='video',live=1,live_status='postlive')))
        with self.assertRaises(live.LiveError):
            live.live_info(dict(type='live',live_status='started'))

    def test_sliding_http_playlist_remuxes_without_duplicate_or_missing_av(self):
        ffmpeg = os.environ.get('FFMPEG') or shutil.which('ffmpeg')
        if not ffmpeg:
            self.skipTest('Для интеграционной проверки декодирования нужен FFmpeg')
        with tempfile.TemporaryDirectory() as temp:
            folder = Path(temp)
            subprocess.run([ffmpeg,'-v','error','-f','lavfi','-i','testsrc2=size=160x96:rate=10',
                            '-f','lavfi','-i','sine=sample_rate=48000','-t','4','-c:v','libx264',
                            '-g','10','-c:a','aac','-f','hls','-hls_time','1',
                            '-hls_segment_filename',str(folder/'%d.ts'),str(folder/'vod.m3u8')],check=True)
            visits = []
            playlists = []
            class Handler(BaseHTTPRequestHandler):
                def log_message(self,*args):
                    pass

                def do_GET(self):
                    path = self.path
                    visits.append(path)
                    if path == '/master':
                        body = b'#EXTM3U\n#EXT-X-STREAM-INF:RESOLUTION=160x96,BANDWIDTH=280000\nmedia\n'
                    elif path == '/media':
                        if visits.count(path) in (2, 3):
                            self.send_error(503)
                            return
                        playlists.append(path)
                        n = len(playlists)
                        seq = min(n-1,2)
                        lines = ['#EXTM3U','#EXT-X-TARGETDURATION:1','#EXT-X-MEDIA-SEQUENCE:'+str(seq)]
                        for i in (seq,seq+1):
                            lines += ['#EXTINF:1,',str(i)+'.ts']
                        if n >= 3:
                            lines.append('#EXT-X-ENDLIST')
                        body = '\n'.join(lines).encode()
                    else:
                        body = (folder / path.lstrip('/')).read_bytes()
                        if path == '/2.ts':
                            attempt = visits.count(path)
                            if attempt <= 2:
                                self.send_error(503)
                                return
                            if attempt == 3:
                                self.send_response(200)
                                self.send_header('Content-Length', str(len(body)))
                                self.end_headers()
                                self.wfile.write(body[:len(body)//2])
                                return
                    self.send_response(200)
                    self.send_header('Content-Length',str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)

            with HTTPServer(('127.0.0.1',0), Handler) as server:
                thread = threading.Thread(target=server.serve_forever,daemon=True)
                thread.start()
                try:
                    out = io.BytesIO()
                    live.fetch_live(Loopback(),'http://127.0.0.1:%d/master'%server.server_port,360,out)
                finally:
                    server.shutdown()
                    thread.join()
            expected = [str(i)+'.ts' for i in range(4)]
            self.assertEqual([p[1:] for p in visits if p.endswith('.ts')],
                             ['0.ts', '1.ts'] + ['2.ts']*4 + ['3.ts'])
            self.assertEqual(visits.count('/master'), 1)
            self.assertEqual(out.getvalue(),b''.join((folder/p).read_bytes() for p in expected))
            subprocess.run([ffmpeg,'-v','error','-xerror','-i','pipe:0','-map','0:v','-map','0:a',
                            '-f','null','-'], input=out.getvalue(),check=True)


if __name__ == '__main__':
    unittest.main()
