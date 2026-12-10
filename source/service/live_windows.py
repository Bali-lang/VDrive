"""Prepare local HLS, indexed H.264, and completed M4A windows for the BMW player."""
import json
import math
import os
import re
import shutil
import struct
import subprocess
import tempfile
import time
from pathlib import Path

from mp4_core import HDR, REC, demux_video
from vk_live_fetch import LiveError


def pes_origins(data):
    # PTS from the first audio/video PES. These share the transport's 90 kHz clock.
    times = {}
    for off in range(0,len(data),188):
        p=data[off:off+188]
        if not (p[1]&64 and p[3]&16):continue
        pos=5+p[4] if p[3]&32 else 4
        h=p[pos:]
        if len(h)<14 or h[:3]!=b'\x00\x00\x01' or not h[7]&128:continue
        kind='a' if 0xc0<=h[3]<=0xdf else 'v' if 0xe0<=h[3]<=0xef else None
        if kind and kind not in times:
            a,b,c,d,e=h[9:14]
            times[kind]=((a>>1&7)<<30)|(b<<22)|((c>>1)<<15)|(d<<7)|(e>>1)
            if len(times)==2:return times
    raise LiveError('В сегменте эфира отсутствуют метки времени звука или видео')


def independent_picture(data):
    # Inspect only the start of the first video PES. The new decoder needs
    # parameter sets and an IDR before any predicted picture.
    pid = None
    payload = bytearray()
    for off in range(0, min(len(data), 256 * 1024), 188):
        packet = data[off:off+188]
        if len(packet) < 188 or not packet[3] & 16:
            continue
        stream = (packet[1] & 31) << 8 | packet[2]
        pos = 5 + packet[4] if packet[3] & 32 else 4
        chunk = packet[pos:]
        if packet[1] & 64:
            if stream == pid:
                break
            if len(chunk) < 9 or chunk[:3] != b'\x00\x00\x01' or not 0xe0 <= chunk[3] <= 0xef:
                continue
            if pid is None:
                pid = stream
            chunk = chunk[9+chunk[8]:]
        if stream == pid:
            payload.extend(chunk)
            if len(payload) >= 4096:
                break
    headers = set()
    for match in re.finditer(b'\x00\x00\x01(.)', payload, re.DOTALL):
        kind = match[1][0] & 31
        if 1 <= kind <= 5:
            return kind == 5 and {7, 8} <= headers
        headers.add(kind)
    return False


class Windows:
    history_seconds = 65

    def __init__(self, folder, remux=None, window_seconds=None, emit=None):
        self.folder = Path(folder)
        self.remux = remux or str(Path(__file__).with_name('live-remux'))
        self.window_seconds = window_seconds
        self.first_seconds = None
        self.playback_cursor = None
        self.emit = emit or (lambda **v: print(json.dumps(v), flush=True))
        self.seq = 0
        self.clock = 0
        self.start = 0
        self.part = 0
        self.count = 0
        self.files = []
        self.retired = []
        self.previous = None
        self.current_segments = []
        self.target = 0
        self.origin = None
        self.expected_pts = None
        self.unlocked = False
        self.title = self.artist = self.marker = ''

    def history(self, seconds):
        if self.window_seconds is None:
            # Start from the retained broadcast history. On a short live playlist,
            # the next window must fit the lead remaining while the first plays.
            self.window_seconds = max(3, min(60, seconds-8, 0.75 * seconds)) if seconds>=12 else max(2, seconds/2)
            self.first_seconds = min(8, self.window_seconds)

    @property
    def directory(self):
        return self.folder / ('w%d' % self.part)

    def convert(self, arguments):
        try:
            subprocess.run([self.remux,'-nostdin','-y','-hide_banner','-loglevel','error'] + arguments,
                           stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,
                           timeout=20,check=True)
        except (OSError,subprocess.SubprocessError) as e:
            raise LiveError('Не удалось подготовить дорожки эфира VK') from e

    def aligned(self, data):
        if self.count or not self.expected_pts or not independent_picture(data):
            return False
        try:
            pts = pes_origins(data)
        except LiveError:
            return False
        # Compare both 33-bit MPEG clocks, including their wrap at 2**33.
        return all(abs((pts[k] - end + 2**32) % 2**33 - 2**32) <= 9000
                   for k, end in self.expected_pts.items())

    def segment(self, data, seconds, source_seq, target):
        # One playing window and two ahead. A fast CDN (including ENDLIST)
        # cannot evict either audio or video which the player has not consumed.
        while self.playback_cursor and self.part >= 3:
            try:
                with self.playback_cursor.open('rb') as fp:
                    value = fp.read(20)
                cursor = int(value)
            except (OSError, ValueError):
                cursor = -1
            if 0 <= cursor < self.part and self.part <= cursor + 2:
                break
            time.sleep(0.1)
        if self.previous is not None and source_seq != self.previous + 1:
            raise LiveError('В потоке VK пропущен сегмент')
        self.previous = source_seq
        if shutil.disk_usage(self.folder).free < 128 * 1024**2:
            raise LiveError('Недостаточно места для буфера эфира')
        used=sum(p.stat().st_size for p in self.folder.rglob('*') if p.is_file())
        if used + len(data)*6 > 260*1024**2:
            raise LiveError('Превышен размер буфера эфира')
        pts=pes_origins(data)
        self.expected_pts = {k: stamp + round(seconds * 90000) for k, stamp in pts.items()}
        if self.count == 0:
            self.origin=pts['a']
            self.directory.mkdir(mode=0o755)
        segment = self.folder / ('s%d.ts' % self.seq)
        segment.write_bytes(data)
        os.chmod(segment, 0o644)
        with tempfile.TemporaryDirectory(dir=self.folder) as tmpdir:
            tmp = Path(tmpdir)
            mux = tmp/'picture.mp4'
            self.convert(['-i',str(segment),'-map','0:v:0','-c','copy','-movflags',
                          '+frag_keyframe+empty_moov+default_base_moof',str(mux)])
            with mux.open('rb') as src:
                demux_video(src,str(tmp),seconds,lambda *unused:None)
            idx = (tmp/'index.bin').read_bytes()
            magic,version,w,h,fps_num,fps_den,count = HDR.unpack_from(idx)
            if magic != b'MGYI' or count < 1 or len(idx) != HDR.size+count*REC.size:
                raise LiveError('Повреждён видеоиндекс эфира VK')
            dest = self.directory/'index.bin'
            if not self.count:
                dest.write_bytes(HDR.pack(magic,version,w,h,fps_num,fps_den,0))
            with (self.directory/'video.h264.part').open('ab') as video:
                offset=video.tell()
                with (tmp/'video.h264').open('rb') as source:
                    shutil.copyfileobj(source,video)
            ticks=((pts['v']-self.origin+2**32)%2**33)-2**32
            delta=round(ticks/90)
            if abs(delta-(self.clock-self.start)*1000)>1500:
                raise LiveError('Изменились метки времени эфира VK')
            with dest.open('r+b',buffering=0) as index:
                index.seek(0,2)
                for pts,pos,size,key in REC.iter_unpack(idx[HDR.size:]):
                    index.write(REC.pack(max(0,pts+delta),pos+offset,size,key))
                self.count+=count
                index.seek(16)
                index.write(struct.pack('<I', self.count))
        self.current_segments.append(segment)
        self.files.append((self.seq,seconds,segment))
        self.seq+=1
        self.clock+=seconds
        self.target=max(self.target,target,math.ceil(seconds))
        # Preserve the initial origin while it fits, then publish a normal sliding HLS window.
        while sum(row[1] for row in self.files) - self.files[0][1] > 150:
            removed=self.files.pop(0)[2]
            removed.unlink()
        self.playlist(False)
        self.emit(ev='data',part=self.part,start=round(self.start*1000),end=round(self.clock*1000))
        if self.clock-self.start >= (self.first_seconds if self.part==0 and self.first_seconds else self.window_seconds):
            self.seal()

    def playlist(self, ended):
        if not self.files: return
        # Before MP40's first advancing clock, expose only the first three segments.
        # A client that picks three target durations back therefore also starts at our origin.
        self.unlocked=self.unlocked or (self.folder/'playlist.go').is_file()
        rows=self.files if self.unlocked else self.files[:3]
        lines=['#EXTM3U','#EXT-X-VERSION:3','#EXT-X-TARGETDURATION:%d'%self.target,
               '#EXT-X-MEDIA-SEQUENCE:%d'%rows[0][0],'#EXT-X-START:TIME-OFFSET=0,PRECISE=YES']
        for seq,seconds,seg in rows:
            lines.extend(('#EXTINF:%.6f,'%seconds,seg.name))
        if ended and (self.unlocked or len(rows)==len(self.files)):lines.append('#EXT-X-ENDLIST')
        temp=self.folder/'index.m3u8.tmp'
        temp.write_text('\n'.join(lines)+'\n', encoding='ascii')
        os.chmod(temp,0o644)
        temp.replace(self.folder/'index.m3u8')

    def seal(self):
        if not self.count: return
        directory=self.directory
        combined=directory/'input.ts'
        try:
            with combined.open('wb') as out:
                for segment in self.current_segments:
                    with segment.open('rb') as src:
                        shutil.copyfileobj(src,out)
            dest=directory/'audio.m4a'
            self.convert(['-i',str(combined),'-map','0:a:0','-c','copy','-bsf:a','aac_adtstoasc',
                          '-avoid_negative_ts','make_zero','-metadata','title='+self.title,'-metadata','artist='+self.artist,'-metadata','description='+self.marker,
                          '-movflags','+faststart',str(dest)])
            if dest.stat().st_size < 100:raise LiveError('В эфире нет звука')
            os.chmod(dest,0o644)
        finally:
            if combined.exists():combined.unlink()
        (directory/'video.h264.part').replace(directory/'video.h264')
        self.emit(ev='ready',part=self.part,start=round(self.start*1000),end=round(self.clock*1000))
        self.retired.append(directory)
        if len(self.retired)>3:shutil.rmtree(self.retired.pop(0))
        self.start=self.clock
        self.part+=1
        self.count=0
        self.current_segments=[]

    def finish(self):
        self.seal()
        self.playlist(True)
        self.emit(ev='end')
