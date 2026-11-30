"""Demux ordinary H.264/AAC MP4 without ffmpeg on the head unit.

Container helpers and the MGYI index format come from RideTube (GPL-3.0+).
Input is bounded and sample ranges are validated before any media is published.
"""
import os
import struct
from fractions import Fraction

from mp4_core import AnnexB, HDR, REC, boxes, kid, flat_moov, tags_udta

MAX_MOOV = 32 << 20
MAX_SAMPLES = 500_000


def integers(data, start, count, width=4, signed=False):
    if count < 0 or count > MAX_SAMPLES or start + count * width > len(data):
        raise ValueError('MP4: invalid sample table')
    fmt = ('i' if signed else 'I') if width == 4 else 'Q'
    return struct.unpack_from('>' + fmt * count, data, start)


def moov_box(file):
    file.seek(0, 2)
    size = file.tell()
    at = 0
    while at + 8 <= size:
        file.seek(at)
        head = file.read(16)
        n, typ = struct.unpack_from('>I4s', head)
        hdr = 8
        if n == 1:
            n, hdr = struct.unpack_from('>Q', head, 8)[0], 16
        if n == 0:
            n = size - at
        if n < hdr or at + n > size:
            raise ValueError('MP4: invalid box size')
        if typ == b'moov':
            if n > MAX_MOOV:
                raise ValueError('MP4: sample table too large')
            file.seek(at)
            return file.read(n), size
        at += n
    raise ValueError('MP4: missing moov')


def track(moov, wanted):
    for typ, start, end in boxes(moov, 8):
        if typ != b'trak':
            continue
        hs, _ = kid(moov, start, end, b'mdia', b'hdlr')
        if moov[hs + 8:hs + 12] != wanted:
            continue
        ms, _ = kid(moov, start, end, b'mdia', b'mdhd')
        scale = struct.unpack_from('>I', moov, ms + (20 if moov[ms] else 12))[0]
        if not scale:
            raise ValueError('MP4: zero timescale')
        st, se = kid(moov, start, end, b'mdia', b'minf', b'stbl')
        ds, de = kid(moov, st, se, b'stsd')
        codec = moov[ds + 12:ds + 16]
        ss, _ = kid(moov, st, se, b'stsz')
        constant, count = struct.unpack_from('>II', moov, ss + 4)
        if not 0 < count <= MAX_SAMPLES:
            raise ValueError('MP4: invalid sample count')
        sizes = (constant,) * count if constant else integers(moov, ss + 12, count)
        ts, _ = kid(moov, st, se, b'stts')
        runs = integers(moov, ts + 8, struct.unpack_from('>I', moov, ts + 4)[0] * 2)
        durations = []
        for n, duration in zip(runs[::2], runs[1::2]):
            if n > count - len(durations) or not duration:
                raise ValueError('MP4: invalid timestamps')
            durations.extend([duration] * n)
        if len(durations) != count:
            raise ValueError('MP4: timestamp count mismatch')
        composition = [0] * count
        try:
            cs, _ = kid(moov, st, se, b'ctts')
        except ValueError:
            cs = None
        if cs is not None:
            nr = struct.unpack_from('>I', moov, cs + 4)[0]
            if nr > count or cs + 8 + nr * 8 > len(moov):
                raise ValueError('MP4: invalid composition table')
            at = 0
            for i in range(nr):
                n = struct.unpack_from('>I', moov, cs + 8 + 8 * i)[0]
                delta = struct.unpack_from('>i' if moov[cs] == 1 else '>I', moov, cs + 12 + 8 * i)[0]
                if n > count - at:
                    raise ValueError('MP4: invalid composition count')
                composition[at:at + n] = [delta] * n
                at += n
            if at != count:
                raise ValueError('MP4: composition count mismatch')
        try:
            co, _ = kid(moov, st, se, b'stco')
            width = 4
        except ValueError:
            co, _ = kid(moov, st, se, b'co64')
            width = 8
        offsets = integers(moov, co + 8, struct.unpack_from('>I', moov, co + 4)[0], width)
        sc, _ = kid(moov, st, se, b'stsc')
        runs = integers(moov, sc + 8, struct.unpack_from('>I', moov, sc + 4)[0] * 3)
        chunk_runs = list(zip(runs[::3], runs[1::3], runs[2::3]))
        if not chunk_runs or chunk_runs[0][0] != 1 or any(r[2] != 1 for r in chunk_runs):
            raise ValueError('MP4: unsupported sample description')
        samples, sample_index, run = [], 0, 0
        for chunk_index, offset in enumerate(offsets, 1):
            while run + 1 < len(chunk_runs) and chunk_runs[run + 1][0] <= chunk_index:
                run += 1
            n = chunk_runs[run][1]
            if not n or sample_index + n > count:
                raise ValueError('MP4: invalid chunk map')
            for sample_size in sizes[sample_index:sample_index + n]:
                if not 0 < sample_size <= 32 << 20:
                    raise ValueError('MP4: invalid sample size')
                samples.append((offset, sample_size))
                offset += sample_size
            sample_index += n
        if sample_index != count:
            raise ValueError('MP4: missing chunks')
        try:
            sy, _ = kid(moov, st, se, b'stss')
            sync = set(integers(moov, sy + 8, struct.unpack_from('>I', moov, sy + 4)[0]))
        except ValueError:
            sync = set(range(1, count + 1))
        return dict(scale=scale, codec=codec, stsd=moov[ds - 8:de],
                    samples=samples, durations=durations, composition=composition,
                    sync=sync, entry=(ds + 16, ds + 8 + struct.unpack_from('>I', moov, ds + 8)[0]))
    raise ValueError('MP4: missing ' + wanted.decode() + ' track')


def demux(source, folder, title='', channel='', progress=lambda *args: None):
    with open(source, 'rb') as file:
        moov, size = moov_box(file)
        audio, video = track(moov, b'soun'), track(moov, b'vide')
        if audio['codec'] != b'mp4a' or video['codec'] not in (b'avc1', b'avc3'):
            raise ValueError('Нужен ролик в H.264/AAC')
        for tr in (audio, video):
            if any(offset < 0 or offset + n > size for offset, n in tr['samples']):
                raise ValueError('MP4: sample outside file')
        # One contiguous audio chunk: offsets no longer depend on the source's interleaving.
        chunks = [(0, len(audio['samples']))]
        udta = tags_udta(title, channel)
        sizes = [s[1] for s in audio['samples']]
        header = b'\x00\x00\x00\x1cftypM4A \x00\x00\x00\x00M4A mp42isom'
        moov_a = flat_moov(audio['scale'], audio['stsd'], audio['durations'], sizes, chunks, [0], udta)
        offset = len(header) + len(moov_a) + 8
        moov_a = flat_moov(audio['scale'], audio['stsd'], audio['durations'], sizes, chunks, [offset], udta)
        out = os.path.join(folder, 'audio.m4a.part')
        with open(out, 'wb') as audio_file:
            audio_file.write(header + moov_a + struct.pack('>I4s', sum(sizes) + 8, b'mdat'))
            for offset, n in audio['samples']:
                file.seek(offset)
                audio_file.write(file.read(n))
        os.replace(out, os.path.join(folder, 'audio.m4a'))
        es, ee = video['entry']
        width, height = struct.unpack_from('>HH', moov, es + 24)
        cs, ce = kid(moov, es + 78, ee, b'avcC')
        annex = AnnexB(moov[cs:ce])
        fps = Fraction(video['scale'], video['durations'][0]).limit_denominator(1001)
        if fps.numerator > 65535 or fps.denominator > 65535:
            raise ValueError('MP4: unsupported frame rate')
        first_pts = min(d + c for d, c in zip(_dts(video['durations']), video['composition']))
        vpath, ipath = os.path.join(folder, 'video.h264.part'), os.path.join(folder, 'index.bin.part')
        with open(vpath, 'wb') as vf, open(ipath, 'wb') as ix:
            ix.write(HDR.pack(b'MGYI', 1, width, height, fps.numerator, fps.denominator, 0))
            for i, ((offset, n), dts, cto) in enumerate(zip(video['samples'], _dts(video['durations']), video['composition'])):
                file.seek(offset)
                au = annex.convert(file.read(n))
                key = (i + 1) in video['sync']
                ms = max(0, round((dts + cto - first_pts) * 1000 / video['scale']))
                ix.write(REC.pack(ms, vf.tell(), len(au), key))
                vf.write(au)
            ix.seek(16)
            ix.write(struct.pack('<I', len(video['samples'])))
        os.replace(vpath, os.path.join(folder, 'video.h264'))
        os.replace(ipath, os.path.join(folder, 'index.bin'))
        duration = round(sum(video['durations']) * 1000 / video['scale'])
        progress(duration, len(video['samples']), os.path.getsize(os.path.join(folder, 'video.h264')))
        return {'duration_ms': duration, 'frames': len(video['samples']), 'width': width, 'height': height}


def _dts(durations):
    at = 0
    for duration in durations:
        yield at
        at += duration
