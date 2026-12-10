# SPDX-License-Identifier: GPL-3.0-or-later
"""Bounded MPEG Layer III index and reservoir-primed local seek fragments.

No decoder/binary is installed on the car. Primer frames have empty granules
(silence) but retain the original main-data bytes needed by the target frame.
The audible target follows a short, explicitly reported silent preroll. The
player maps *measured* fragment clocks to the original frame timeline.
"""
import bisect
from array import array
import math
import mmap
import os
import struct

MAX_BYTES = 64 * 1024 * 1024
RESERVE = 512 * 1024 * 1024


class MP3Error(ValueError):
    pass


class Frames:
    """Nine bytes/frame, rather than one Python dictionary per MPEG frame."""
    def __init__(self):
        self.offsets, self.sizes = array('I'), array('H')
        self.crcs, self.reservoirs = array('B'), array('H')
        self.format = None

    def __len__(self):
        return len(self.offsets)

    def append(self, frame):
        if self.format is None:
            self.format = {k: frame[k] for k in ('rate', 'version', 'channels', 'side', 'samples')}
        self.offsets.append(frame['offset'])
        self.sizes.append(frame['size'])
        self.crcs.append(frame['crc'])
        self.reservoirs.append(frame['reservoir'])

    def __getitem__(self, index):
        if isinstance(index, slice):
            return [self[n] for n in range(*index.indices(len(self)))];
        result = dict(self.format)
        result.update(offset=self.offsets[index], size=self.sizes[index], crc=self.crcs[index], reservoir=self.reservoirs[index])
        result['payload'] = result['offset'] + 4 + result['crc'] + result['side']
        return result


def header(data, offset):
    if offset + 4 > len(data):
        return None
    word = int.from_bytes(data[offset:offset + 4], 'big')
    version = (word >> 19) & 3
    rate = (word >> 10) & 3
    bitrate = (word >> 12) & 15
    if (word >> 21 != 0x7ff or version == 1 or (word >> 17) & 3 != 1
            or rate == 3 or bitrate in (0, 15) or word & 3 == 2):
        return None
    sample_rate = (44100, 48000, 32000)[rate] // (1 if version == 3 else 2 if version == 2 else 4)
    kbps = ((0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320)
            if version == 3 else (0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160))[bitrate]
    size = (144000 if version == 3 else 72000) * kbps // sample_rate + ((word >> 9) & 1)
    channels = 1 if (word >> 6) & 3 == 3 else 2
    side = (17 if channels == 1 else 32) if version == 3 else (9 if channels == 1 else 17)
    crc = 0 if word & 0x10000 else 2
    if size < 4 + crc + side or offset + size > len(data):
        return None
    return {'offset': offset, 'size': size, 'rate': sample_rate, 'version': version,
            'channels': channels, 'side': side, 'crc': crc, 'kbps': kbps,
            'samples': 1152 if version == 3 else 576}


def metadata(data, frame):
    start = frame['offset']
    xing = start + 4 + frame['crc'] + frame['side']
    kind = data[xing:xing + 4]
    if kind in (b'Xing', b'Info'):
        return kind.decode('ascii')
    if data[start + 36:start + 40] == b'VBRI':
        return 'VBRI'
    return ''


class Index:
    def __init__(self, data):
        if not data or len(data) > MAX_BYTES:
            raise MP3Error('MP3 вне лимита 64 МиБ.')
        self.data = data
        pos = 0
        # ID3v2 size is synchsafe, excluding its 10-byte header and v2.4 footer.
        while data[pos:pos + 3] == b'ID3':
            if pos + 10 > len(data) or data[pos + 3] not in (2, 3, 4) or any(v & 128 for v in data[pos + 6:pos + 10]):
                raise MP3Error('Повреждённый ID3v2.')
            size = sum(v << shift for v, shift in zip(data[pos + 6:pos + 10], (21, 14, 7, 0)))
            pos += 10 + size + (10 if data[pos + 3] == 4 and data[pos + 5] & 16 else 0)
            if pos > len(data):
                raise MP3Error('Оборванный ID3v2.')
        self.frames, self.times = Frames(), array('d')
        self.tag = ''
        samples = 0
        while pos < len(data):
            # Only recognized trailing tags, never silently accept a broken frame.
            if len(data) - pos == 128 and data[pos:pos + 3] == b'TAG':
                break
            if data[pos:pos + 8] == b'APETAGEX' or (len(data) - pos <= 4096 and not any(data[pos:])):
                break
            frame = header(data, pos)
            if not frame:
                raise MP3Error('Повреждённый или неподдерживаемый MPEG Layer III: байт ' + str(pos))
            if self.frames and any(frame[k] != self.frames.format[k] for k in ('rate', 'version', 'channels')):
                raise MP3Error('MP3 меняет формат внутри трека.')
            tag = metadata(data, frame) if not self.frames else ''
            if tag and not self.tag:
                self.tag = tag
                pos += frame['size']
                continue
            side = pos + 4 + frame['crc']
            frame['reservoir'] = ((data[side] << 1) | (data[side + 1] >> 7)) if frame['version'] == 3 else data[side]
            frame['payload'] = pos + 4 + frame['crc'] + frame['side']
            self.times.append(samples * 1000 / frame['rate'])
            self.frames.append(frame)
            samples += frame['samples']
            pos += frame['size']
        if len(self.frames) < 2:
            raise MP3Error('В MP3 недостаточно полных кадров.')
        self.duration = samples * 1000 / self.frames[0]['rate']
        self.end = pos

    def info(self):
        bits = sum(self.frames.sizes) * 8
        return {'codec': 'mp3', 'bitrate': round(bits * 1000 / self.duration),
                'sampleRate': self.frames[0]['rate'], 'durationMs': self.duration,
                'frames': len(self.frames), 'metadata': self.tag}

    def plan(self, target):
        if not math.isfinite(target):
            raise MP3Error('Некорректная позиция.')
        target = min(max(0, target), max(0, self.duration - 1))
        index = max(0, bisect.bisect_right(self.times, target) - 1)
        frame = self.frames[index]
        # The first audible frame must find exactly its original reservoir tail.
        need, start = frame['reservoir'], index
        while need > 0 and start > 0:
            start -= 1
            prev = self.frames[start]
            need -= prev['offset'] + prev['size'] - prev['payload']
        if need > 0:
            raise MP3Error('MP3 ссылается на отсутствующий bit reservoir.')
        primers, reservoir_bytes = [], 0
        for prev in self.frames[start:index]:
            raw = bytearray(self.data[prev['offset']:prev['offset'] + prev['size']])
            raw[1] |= 1  # primer has no CRC; original payload tail stays in place
            raw[4:4 + prev['side'] + prev['crc']] = bytes(prev['side'] + prev['crc'])
            # Keep earlier primer payload too (setting every backpointer to zero
            # would discard history in decoders that compact the reservoir).
            back = min(reservoir_bytes, 511 if prev['version'] == 3 else 255)
            if prev['version'] == 3:
                raw[4], raw[5] = back >> 1, (back & 1) << 7
            else:
                raw[4] = back
            primers.append(bytes(raw))
            reservoir_bytes += prev['size'] - 4 - prev['side']
        primer = b''.join(primers)
        # A fresh Xing frame describes this fragment, never the original duration.
        # No copied LAME delay/padding: BMW gapless behaviour is not assumed.
        first = bytearray(self.data[frame['offset']:frame['offset'] + frame['size']])
        first[1] |= 1
        if len(first) < 4 + frame['side'] + 16:
            # Low-bitrate MPEG-2 stereo frames can have only three payload
            # bytes. Use a larger *new* VBR metadata frame of the same format.
            first[2] = (first[2] & 15) | (0x90 if frame['version'] == 3 else 0x80)
            kbps = 128 if frame['version'] == 3 else 64
            size = (144000 if frame['version'] == 3 else 72000) * kbps // frame['rate'] + ((first[2] >> 1) & 1)
            first = first[:4] + bytes(size - 4)
        first[4:] = bytes(len(first) - 4)
        tag_at = 4 + frame['side']
        if tag_at + 16 > len(first):
            raise MP3Error('Недостаточно места для заголовка фрагмента.')
        byte_count = len(first) + len(primer) + self.end - frame['offset']
        first[tag_at:tag_at + 16] = b'Xing' + struct.pack('>III', 3, len(self.frames) - start, byte_count)
        duration = self.duration - self.times[start]
        preroll = (index - start) * frame['samples'] * 1000 / frame['rate']
        return bytes(first) + primer, frame['offset'], {'offsetMs': self.times[start], 'durationMs': duration,
                                    'targetMs': target, 'audibleMs': self.times[index],
                                    'prerollMs': preroll, 'frameMs': frame['samples'] * 1000 / frame['rate'],
                                    'totalMs': self.duration, 'firstFrame': index,
                                    'primerFrames': index - start}

    def fragment(self, target):
        """Convenience for small host fixtures; production prepare() streams."""
        prefix, offset, info = self.plan(target)
        return prefix + self.data[offset:self.end], info


def prepare_audio(source, destination, target):
    if os.path.islink(source) or not os.path.isfile(source) or os.path.getsize(source) > MAX_BYTES:
        raise MP3Error('Некорректный исходный MP3.')
    part = destination + '.part'
    try:
        with open(source, 'rb') as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as mapped:
            index = Index(mapped)
            prefix, offset, info = index.plan(float(target))
            stat = os.statvfs(os.path.dirname(destination))
            if stat.f_bavail * stat.f_frsize - len(prefix) - index.end + offset < RESERVE:
                raise MP3Error('Для фрагмента нужен резерв 512 МиБ.')
            fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o644)
            with os.fdopen(fd, 'wb') as output:
                output.write(prefix)
                stream.seek(offset)
                remaining = index.end - offset
                while remaining:
                    chunk = stream.read(min(128 * 1024, remaining))
                    if not chunk:
                        raise MP3Error('Исходный MP3 изменился при чтении.')
                    stat = os.statvfs(os.path.dirname(destination))
                    if stat.f_bavail * stat.f_frsize - len(chunk) < RESERVE:
                        raise MP3Error('Для фрагмента нужен резерв 512 МиБ.')
                    output.write(chunk)
                    remaining -= len(chunk)
            os.replace(part, destination)
    finally:
        if os.path.exists(part):
            os.unlink(part)
    return info


def prepare(source, destination, target, *, cancelled=None):
    """Keep native title/art and give the fragment its own measured TLEN."""
    import stat
    from metadata_tags import MetadataError, Cancelled, write_mp3
    fd = os.open(source, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
    try:
        with os.fdopen(fd, 'rb') as stream:
            before = os.fstat(stream.fileno())
            if not stat.S_ISREG(before.st_mode) or not 0 < before.st_size <= MAX_BYTES:
                raise MP3Error('Некорректный исходный MP3.')
            with mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as mapped:
                index = Index(mapped)
                prefix, offset, info = index.plan(float(target))
                try:
                    write_mp3(source, destination, audio_start=offset, audio_end=index.end,
                              audio_prefix=prefix, duration_ms=info['durationMs'],
                              expected_source_stat=before, cancelled=cancelled)
                    info['metadataPreserved'] = True
                    return info
                except Cancelled:
                    raise
                except MetadataError:
                    # Unsupported original tags must not prevent seeking audio.
                    pass
        info = prepare_audio(source, destination, target)
        info['metadataPreserved'] = False
        return info
    except (OSError, MetadataError) as error:
        raise MP3Error(str(error)) from None
