"""A real HTTP CDN that withholds the tail until the test releases it."""
import contextlib
import http.server
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import threading
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))


class Fixture:
    def __init__(self, source, split_gates=False):
        self.source = Path(source)
        self.gate = threading.Event()
        self.video_gate = threading.Event() if split_gates else self.gate
        self.requests = []
        video = (self.source / 'video.mp4').read_bytes()
        at, fragments = 0, 0
        while at + 8 <= len(video):
            size, kind = struct.unpack_from('>I4s', video, at)
            at += size
            if kind == b'mdat':
                fragments += 1
                if fragments >= 9:
                    break
        self.cuts = {'/video.mp4': at, '/audio.mp4': (self.source / 'audio.mp4').stat().st_size // 2}
        if split_gates:
            self.cuts['/audio.mp4'] = (self.source / 'audio.mp4').stat().st_size * 4 // 5
        owner = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                name = self.path.split('?', 1)[0]
                path = owner.source / name.lstrip('/')
                if not path.is_file():
                    self.send_error(404)
                    return
                data = path.read_bytes()
                match = re.fullmatch(r'bytes=(\d+)-', self.headers.get('Range', ''))
                start = int(match[1]) if match else 0
                owner.requests.append((name, start))
                self.send_response(206 if match else 200)
                self.send_header('Content-Length', str(len(data) - start))
                self.send_header('ETag', '"fixture-' + path.name + '"')
                if match:
                    self.send_header('Content-Range', f'bytes {start}-{len(data)-1}/{len(data)}')
                self.end_headers()
                try:
                    offset = start
                    while offset < len(data):
                        cut = owner.cuts.get(name, len(data))
                        gate = owner.video_gate if name == '/video.mp4' else owner.gate
                        if offset >= cut and not gate.wait(15):
                            return
                        end = min(offset + 4096, len(data), cut if offset < cut else len(data))
                        self.wfile.write(data[offset:end])
                        self.wfile.flush()
                        offset = end
                except (BrokenPipeError, ConnectionResetError):
                    pass

        self.server = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.web = LocalWeb(self.server.server_port)

    def close(self):
        self.gate.set()
        self.video_gate.set()
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class LocalWeb:
    def __init__(self, port):
        self.base = 'http://127.0.0.1:' + str(port)

    def open(self, url, headers=None, timeout=15):
        assert url.startswith('https://cdn.invalid/')
        return urllib.request.urlopen(urllib.request.Request(self.base + url[len('https://cdn.invalid'):], headers=headers or {}), timeout=timeout)

    def read(self, url, headers=None, limit=4 * 1024 * 1024):
        with self.open(url, headers) as response:
            data = response.read(limit + 1)
            if len(data) > limit:
                raise ValueError('Fixture response too large')
            return data, response.headers


def prepare(directory, ffmpeg):
    directory = Path(directory)
    directory.mkdir(exist_ok=True, parents=True)
    for name, inputs, codec in [
        ('video', ['-f', 'lavfi', '-i', 'testsrc2=size=256x144:rate=10'],
         ['-an', '-c:v', 'libx264', '-preset', 'ultrafast', '-bf', '2', '-g', '10']),
        ('audio', ['-f', 'lavfi', '-i', 'sine=frequency=1000:sample_rate=44100'],
         ['-vn', '-c:a', 'aac', '-b:a', '128k'])
    ]:
        target = directory / (name + '.mp4')
        if not target.exists():
            subprocess.run([ffmpeg, '-hide_banner', '-loglevel', 'error', *inputs, '-t', '90', *codec,
                            '-movflags', '+empty_moov+frag_keyframe+default_base_moof',
                            '-frag_duration', '1000000', '-y', str(target)], check=True, timeout=40)
    (directory / 'index.mpd').write_text('''<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" type="static"><Period>
    <AdaptationSet mimeType="video/mp4"><Representation codecs="avc1.4D401E" height="144" frameRate="10" bandwidth="300000">
    <BaseURL>video.mp4</BaseURL><SegmentBase/></Representation></AdaptationSet>
    <AdaptationSet mimeType="audio/mp4"><Representation codecs="mp4a.40.2" bandwidth="128000">
    <BaseURL>audio.mp4</BaseURL><SegmentBase/></Representation></AdaptationSet>
    </Period></MPD>''')


if __name__ == '__main__':
    import json
    import sys
    from streaming import dash_streams, fetch_dash
    from vfetch import emit
    source, output = sys.argv[1:3]
    resume_ms = int(sys.argv[3]) if len(sys.argv) > 3 else 0
    fixture = Fixture(source, split_gates=bool(resume_ms))
    def control():
        for line in sys.stdin:
            if line.strip() in ('video', 'continue'):
                fixture.video_gate.set()
            if line.strip() == 'continue':
                fixture.gate.set()
    threading.Thread(target=control, daemon=True).start()
    try:
        streams = dash_streams(fixture.web, 'https://cdn.invalid/index.mpd', 480)
        emit(ev='meta', title='Streaming fixture', duration_s=90)
        fetch_dash(fixture.web, streams, output, {'title':'Streaming fixture','channel':'Test','duration_s':90}, emit, resume_ms=resume_ms)
    except Exception as exc:
        emit(ev='error', msg=str(exc))
        raise
    finally:
        fixture.close()
