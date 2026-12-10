"""Bounded ID3v2.3 metadata editor; Python 3.12 stdlib, no audio remux.

None means preserve; empty text removes that field; cover=b'' removes APIC.
New text uses encoding 1 + UTF-16LE BOM (BMP/UCS-2, Cyrillic included).
Unsupported ID3 dialects/features fail before publishing, never silently strip.
The caller measures duration from MPEG frames, not the provider or old TLEN.
"""
from dataclasses import dataclass
import math
import os
from pathlib import Path
import re
import stat
import struct
import tempfile
import zlib

MAX_FILE_BYTES = 64 * 1024 * 1024
MAX_TAG_BYTES = 2 * 1024 * 1024
MAX_IMAGE_BYTES = 1024 * 1024
MAX_IMAGE_SIDE = 1024
MAX_TEXT_CHARS = 512
MAX_FRAMES = 256
COPY_BYTES = 128 * 1024
RESERVE_BYTES = 512 * 1024 * 1024
MANAGED = frozenset(('TIT2', 'TPE1', 'TALB', 'TLEN', 'APIC'))
V23_TEXT = frozenset('TALB TBPM TCOM TCON TCOP TDAT TDLY TENC TEXT TFLT TIME '
                     'TIT1 TIT2 TIT3 TKEY TLAN TLEN TMED TOAL TOFN TOLY TOPE '
                     'TORY TOWN TPE1 TPE2 TPE3 TPE4 TPOS TPUB TRCK TRDA TRSN '
                     'TRSO TSIZ TSRC TSSE TYER'.split())


class MetadataError(ValueError):
    pass


class Cancelled(MetadataError):
    pass


def _check(cancelled):
    if cancelled is not None and cancelled():
        raise Cancelled('Metadata job cancelled')


def _syncsafe(n):
    return bytes((n >> 21 & 127, n >> 14 & 127, n >> 7 & 127, n & 127))


def _unsyncsafe(raw):
    if len(raw) != 4 or any(x & 128 for x in raw):
        raise MetadataError('Invalid ID3 synchsafe size')
    return sum(x << n for x, n in zip(raw, (21, 14, 7, 0)))


def _unsynchronise(raw):
    # v2.3: frame sizes are before this tag-wide transform; tag size is after.
    return re.sub(b'\xff(?=[\x00\xe0-\xff]|$)', b'\xff\x00', raw)


def _deunsynchronise(raw):
    return raw.replace(b'\xff\x00', b'\xff')


def _text(value):
    if not isinstance(value, str) or len(value) > MAX_TEXT_CHARS:
        raise MetadataError('Text exceeds 512 characters or is not a string')
    if '\x00' in value or any(ord(c) < 32 and c not in '\t\n\r' for c in value):
        raise MetadataError('Text contains a control character')
    # v2.3 specifies UCS-2; avoid surrogate pairs that older readers mishandle.
    value = ''.join(c if ord(c) <= 0xffff and not 0xd800 <= ord(c) <= 0xdfff else '\ufffd' for c in value)
    return b'\x01\xff\xfe' + value.encode('utf-16-le')


def decode_text(raw):
    if not raw:
        raise MetadataError('Missing text encoding')
    try:
        enc, body = raw[0], raw[1:]
        if enc == 0:
            return body.decode('latin1').rstrip('\x00')
        if enc == 1 and body[:2] in (b'\xff\xfe', b'\xfe\xff'):
            return body.decode('utf-16').rstrip('\x00')
        if enc == 2:
            return body.decode('utf-16-be').rstrip('\x00')
        if enc == 3:
            return body.decode('utf-8').rstrip('\x00')
    except UnicodeError as error:
        raise MetadataError('Invalid ID3 text') from error
    raise MetadataError('Unsupported ID3 text encoding')


def image_info(data, declared_mime=None):
    """Identify bounded JPEG/PNG from bytes, not extension or HTTP alone.

    This is a container/dimension check, not a full JPEG/PNG pixel decoder.
    PNG CRCs are checked. The isolated UI worker must still bound decoding.
    """
    if not isinstance(data, bytes) or not 0 < len(data) <= MAX_IMAGE_BYTES:
        raise MetadataError('Cover must be bytes, at most 1 MiB')
    width = height = 0
    if data.startswith(b'\x89PNG\r\n\x1a\n'):
        mime, at, seen_data, done = 'image/png', 8, False, False
        while at + 12 <= len(data):
            n = int.from_bytes(data[at:at + 4], 'big')
            end = at + 12 + n
            if end > len(data):
                raise MetadataError('Truncated PNG chunk')
            kind, payload = data[at + 4:at + 8], data[at + 8:at + 8 + n]
            crc = int.from_bytes(data[at + 8 + n:end], 'big')
            if zlib.crc32(kind + payload) != crc:
                raise MetadataError('PNG CRC mismatch')
            if at == 8:
                if kind != b'IHDR' or n != 13:
                    raise MetadataError('Invalid PNG IHDR')
                width, height = struct.unpack('>II', payload[:8])
            elif kind == b'IHDR':
                raise MetadataError('Duplicate PNG IHDR')
            if kind == b'IDAT':
                seen_data = True
            if kind == b'IEND':
                done = n == 0 and end == len(data) and seen_data
                break
            at = end
        if not done:
            raise MetadataError('Incomplete PNG')
    elif data.startswith(b'\xff\xd8') and data.endswith(b'\xff\xd9'):
        mime, at = 'image/jpeg', 2
        while at < len(data) - 2:
            if data[at] != 255:
                raise MetadataError('Invalid JPEG marker')
            while at < len(data) and data[at] == 255:
                at += 1
            if at >= len(data):
                break
            marker = data[at]
            at += 1
            if marker in (0x00, 0xd8, 0xd9) or 0xd0 <= marker <= 0xd7:
                raise MetadataError('Unexpected JPEG marker')
            if at + 2 > len(data):
                raise MetadataError('Truncated JPEG segment')
            n = int.from_bytes(data[at:at + 2], 'big')
            if n < 2 or at + n > len(data):
                raise MetadataError('Invalid JPEG segment size')
            if marker in (0xc0, 0xc1, 0xc2):
                if n < 8 or data[at + 2] != 8:
                    raise MetadataError('Unsupported JPEG precision')
                height, width = struct.unpack('>HH', data[at + 3:at + 7])
            if marker == 0xda:
                break
            at += n
    else:
        raise MetadataError('Cover is not JPEG/PNG (WebP is not supported)')
    if not (0 < width <= MAX_IMAGE_SIDE and 0 < height <= MAX_IMAGE_SIDE):
        raise MetadataError('Invalid cover dimensions, maximum 1024x1024')
    if declared_mime and declared_mime.lower().split(';')[0].strip() != mime:
        raise MetadataError('Cover MIME does not match its bytes')
    return {'mime': mime, 'width': width, 'height': height, 'bytes': len(data)}


def _picture(raw):
    if not raw or raw[0] not in (0, 1, 2, 3):
        raise MetadataError('Invalid APIC encoding')
    end = raw.find(b'\x00', 1, 65)
    if end < 0 or end + 1 >= len(raw):
        raise MetadataError('Invalid APIC MIME')
    try:
        mime = raw[1:end].decode('ascii')
    except UnicodeError as error:
        raise MetadataError('Invalid APIC MIME') from error
    kind, start = raw[end + 1], end + 2
    if raw[0] in (0, 3):
        desc_end = raw.find(b'\x00', start)
        picture_start = desc_end + 1
    else:
        desc_end = next((i for i in range(start, len(raw) - 1, 2) if raw[i:i + 2] == b'\x00\x00'), -1)
        picture_start = desc_end + 2
    if desc_end < 0 or desc_end - start > 260:
        raise MetadataError('Invalid APIC description')
    description = decode_text(bytes((raw[0],)) + raw[start:desc_end]) if desc_end > start else ''
    picture = raw[picture_start:]
    image_info(picture, mime)
    return kind, mime, picture, description


def _apic(picture, mime=None, kind=3, description=''):
    info = image_info(picture, mime)
    mime_type = info['mime'].encode('ascii') + b'\x00' + bytes((kind,))
    if description:
        desc = _text(description)
        return desc[:1] + mime_type + desc[1:] + b'\x00\x00' + picture
    return b'\x00' + mime_type + b'\x00' + picture


@dataclass(frozen=True)
class Tags:
    # Parsed frames are plain v2.3-compatible payloads, not MPEG audio frames.
    frames: tuple = ()
    audio_offset: int = 0

    def values(self):
        return {key: decode_text(raw) for key, raw, flags in self.frames if key in MANAGED - {'APIC'}}

    def front_cover(self):
        for key, raw, flags in self.frames:
            if key == 'APIC':
                kind, mime, picture, _ = _picture(raw)
                if kind == 3:
                    return picture, mime
        return None, None

    def for_fragment(self):
        # Do not transfer byte offsets, lyrics timing, private seek tables, etc.
        return Tags(tuple(f for f in self.frames if f[0] in MANAGED), self.audio_offset)


def read_tags(stream):
    """Read <=2 MiB of leading metadata, leave audio unread; no file.read()."""
    stream.seek(0)
    frames, offset = [], 0
    for _ in range(8):
        head = stream.read(10)
        if head[:3] != b'ID3':
            stream.seek(offset)
            return Tags(tuple(frames), offset)
        if len(head) != 10 or head[3] not in (3, 4) or head[4] != 0:
            raise MetadataError('Only ID3v2.3.0 / simple ID3v2.4.0 are supported')
        version, flags = head[3], head[5]
        if flags & 0x3f:
            raise MetadataError('Unsupported ID3 tag flags/footer/experimental tag')
        size = _unsyncsafe(head[6:10])
        if offset + 10 + size > MAX_TAG_BYTES:
            raise MetadataError('Leading metadata exceeds 2 MiB')
        body = stream.read(size)
        if len(body) != size:
            raise MetadataError('Truncated ID3 tag')
        offset += 10 + size
        if version == 3 and flags & 0x80:
            body = _deunsynchronise(body)
        pos = 0
        if flags & 0x40:
            if len(body) < 4:
                raise MetadataError('Truncated extended header')
            ext = (4 + int.from_bytes(body[:4], 'big')) if version == 3 else _unsyncsafe(body[:4])
            if not (10 if version == 3 else 6) <= ext <= len(body):
                raise MetadataError('Invalid extended header')
            pos = ext  # CRC/padding header is rebuilt with the tag, not copied.
        while pos < len(body):
            if body[pos] == 0:
                if any(body[pos:]):
                    raise MetadataError('Nonzero ID3 padding')
                break
            if pos + 10 > len(body):
                raise MetadataError('Truncated ID3 frame header')
            h = body[pos:pos + 10]
            if not re.fullmatch(b'[A-Z0-9]{4}', h[:4]):
                raise MetadataError('Invalid ID3 frame identifier')
            key = h[:4].decode('ascii')
            n = int.from_bytes(h[4:8], 'big') if version == 3 else _unsyncsafe(h[4:8])
            if n < 1 or pos + 10 + n > len(body) or len(frames) >= MAX_FRAMES:
                raise MetadataError('Invalid ID3 frame size/count')
            raw = body[pos + 10:pos + 10 + n]
            status, fmt = h[8], h[9]
            if version == 3:
                if status & 0x1f or fmt:
                    raise MetadataError('Unsupported ID3 frame flags')
                out_flags = status << 8
            else:
                if status or fmt & ~2:
                    raise MetadataError('Unsupported ID3v2.4 frame flags')
                if flags & 0x80 or fmt & 2:
                    raw = _deunsynchronise(raw)
                if key in V23_TEXT:
                    value = decode_text(raw)
                    if '\x00' in value:
                        raise MetadataError('Cannot losslessly downgrade multi-valued v2.4 text')
                    raw = _text(value)
                elif key == 'APIC':
                    kind, mime, picture, description = _picture(raw)
                    raw = _apic(picture, mime, kind, description)
                elif key not in ('PRIV', 'UFID', 'PCNT'):
                    raise MetadataError('Unsupported v2.4 downgrade: ' + key)
                out_flags = 0
            if key in MANAGED - {'APIC'}:
                value = decode_text(raw)
                # Encoding 2/3 is not legal under a v2.3 header either.
                _text(value)  # bound existing metadata too; retain legal payload.
                if raw[0] not in (0, 1):
                    raise MetadataError('Illegal v2.3 text encoding')
            elif version == 3 and key.startswith('T') and raw[0] not in (0, 1):
                raise MetadataError('Illegal v2.3 text encoding')
            if key == 'APIC':
                _picture(raw)
                if raw[0] not in (0, 1):
                    raise MetadataError('Illegal v2.3 APIC encoding')
            frames.append((key, raw, out_flags))
            pos += 10 + n
    raise MetadataError('Too many consecutive ID3 tags')


def leading_audio_offset(stream):
    """Skip bounded leading ID3 containers when explicitly rebuilding tags.

    Downloads are temporary cache files. Their verified provider metadata may
    replace unsupported source tags, while every MPEG byte stays unchanged.
    Normal write_mp3 callers still use the strict, preserving importer.
    """
    offset = 0
    for _ in range(8):
        stream.seek(offset)
        head = stream.read(10)
        if head[:3] != b'ID3':
            return offset
        if len(head) != 10 or head[3] not in (2, 3, 4):
            raise MetadataError('Invalid leading ID3 container')
        offset += 10 + _unsyncsafe(head[6:10])
        if head[3] == 4 and head[5] & 16:
            offset += 10
        if offset > MAX_TAG_BYTES:
            raise MetadataError('Leading metadata exceeds 2 MiB')
    raise MetadataError('Too many consecutive ID3 tags')


def build_tag(tags=None, *, title=None, artist=None, album=None, duration_ms=None,
              cover=None, cover_mime=None):
    """Build one bounded v2.3 tag; no MPEG parsing, duration is caller-supplied."""
    frames = list((tags or Tags()).frames)
    updates = {'TIT2': title, 'TPE1': artist, 'TALB': album}
    if duration_ms is not None:
        if isinstance(duration_ms, bool) or not isinstance(duration_ms, (int, float)) or not math.isfinite(duration_ms) or not 0 < duration_ms <= 86400000:
            raise MetadataError('Duration must be measured milliseconds in (0, 86400000]')
        updates['TLEN'] = str(max(1, int(duration_ms + 0.5)))
    for key, value in updates.items():
        if value is None:
            continue
        payload = _text(value)
        frames = [f for f in frames if f[0] != key]
        if value:
            frames.append((key, payload, 0))
    if cover is not None:
        frames = [f for f in frames if f[0] != 'APIC']
        if cover:
            frames.append(('APIC', _apic(cover, cover_mime), 0))
    if not frames or len(frames) > MAX_FRAMES:
        raise MetadataError('ID3 tag must have 1..256 frames')
    # Collapse managed duplicate single-value frames; preserve other v2.3 frames.
    last = {key: i for i, (key, _, _) in enumerate(frames) if key in MANAGED - {'APIC'}}
    ordered = []
    for i, (key, raw, flags) in enumerate(frames):
        if key in last and last[key] != i:
            continue
        ordered.append(key.encode('ascii') + struct.pack('>IH', len(raw), flags) + raw)
    body = b''.join(ordered)
    if len(body) + 10 > MAX_TAG_BYTES:
        raise MetadataError('Output metadata exceeds 2 MiB')
    # Plain v2.3, as FFmpeg's MP3 muxer writes it. Tag-wide unsynchronisation
    # breaks frame boundaries in FFmpeg's reader when a BOM/JPEG is expanded.
    # Modern ID3 readers skip the declared tag; legacy sync-scanning readers
    # would require a separate, hardware-tested unsynchronised output profile.
    return b'ID3\x03\x00\x00' + _syncsafe(len(body)) + body


def _stamp(st):
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def _space(parent, upcoming):
    st = os.statvfs(parent)
    needed = (upcoming + st.f_frsize - 1) // st.f_frsize * st.f_frsize
    if st.f_bavail * st.f_frsize < RESERVE_BYTES + needed:
        raise MetadataError('Metadata copy needs a 512 MiB free-space reserve')


def write_mp3(source, destination=None, *, audio_start=None, audio_end=None,
              audio_prefix=b'', cancelled=None, expected_source_stat=None,
              replace_tags=False, **metadata):
    """Atomic streaming retag, or tag + new Xing/preroll + original frame range.

    Slicing requires explicit measured duration_ms. Destination must have a
    generation-specific name in the caller's private cache. Our random *.part
    is cleaned on Python exceptions/cancellation, not SIGKILL/power loss; the
    parent may remove the entire cancelled generation directory after exit.
    """
    source = Path(source).absolute()
    destination = Path(destination).absolute() if destination is not None else source
    _check(cancelled)
    fd = os.open(source, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0))
    part = None
    try:
        with os.fdopen(fd, 'rb') as inp:
            initial = os.fstat(inp.fileno())
            if not stat.S_ISREG(initial.st_mode) or not 0 < initial.st_size <= MAX_FILE_BYTES:
                raise MetadataError('Source must be a regular MP3, at most 64 MiB')
            if expected_source_stat is not None and _stamp(initial) != _stamp(expected_source_stat):
                raise MetadataError('Source changed since MPEG indexing')
            tags = Tags(audio_offset=leading_audio_offset(inp)) if replace_tags else read_tags(inp)
            sliced = audio_start is not None or audio_end is not None or bool(audio_prefix)
            if sliced and metadata.get('duration_ms') is None:
                raise MetadataError('Fragment needs its own measured duration_ms')
            start = tags.audio_offset if audio_start is None else audio_start
            end = initial.st_size if audio_end is None else audio_end
            if type(start) is not int or type(end) is not int or not tags.audio_offset <= start < end <= initial.st_size:
                raise MetadataError('Invalid MPEG byte range')
            if not isinstance(audio_prefix, bytes) or len(audio_prefix) > COPY_BYTES:
                raise MetadataError('Fragment prefix exceeds 128 KiB')
            inp.seek(start)
            sync = audio_prefix[:2] if audio_prefix else inp.read(2)
            if len(sync) != 2 or sync[0] != 255 or sync[1] & 0xe0 != 0xe0:
                raise MetadataError('Range does not start with MPEG audio')
            tag = build_tag(tags.for_fragment() if sliced else tags, **metadata)
            total = len(tag) + len(audio_prefix) + end - start
            if total > MAX_FILE_BYTES:
                raise MetadataError('Tagged MP3 exceeds 64 MiB')
            parent = destination.parent
            if destination.is_symlink():
                raise MetadataError('Destination is a symlink')
            _space(parent, total)
            _check(cancelled)
            out_fd, part = tempfile.mkstemp(prefix=destination.name + '.meta-', suffix='.part', dir=parent)
            with os.fdopen(out_fd, 'wb') as out:
                os.fchmod(out.fileno(), 0o644)
                out.write(tag)
                out.write(audio_prefix)
                inp.seek(start)
                remaining = end - start
                while remaining:
                    _check(cancelled)
                    chunk = inp.read(min(COPY_BYTES, remaining))
                    if not chunk:
                        raise MetadataError('Source changed during copy')
                    _space(parent, len(chunk))
                    out.write(chunk)
                    remaining -= len(chunk)
                out.flush()
                os.fsync(out.fileno())
            _space(parent, 0)
            if _stamp(os.fstat(inp.fileno())) != _stamp(initial) or _stamp(os.stat(source, follow_symlinks=False)) != _stamp(initial):
                raise MetadataError('Source changed during copy')
            _check(cancelled)
            os.replace(part, destination)
            part = None
            dir_fd = os.open(parent, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
            try:
                os.fsync(dir_fd)
            finally:
                os.close(dir_fd)
            return {'path': str(destination), 'bytes': total, 'tagBytes': len(tag),
                    'copiedAudioBytes': end - start, 'prefixBytes': len(audio_prefix)}
    finally:
        if part is not None:
            try:
                os.unlink(part)
            except FileNotFoundError:
                pass
