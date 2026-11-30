"""Address a static, single-period DASH representation through its in-file SIDX."""
import re
import struct
from fractions import Fraction

from mp4_core import boxes, kid, trak_info

MAX_HEADER = 2 << 20


def seek_metadata(root, periods, period, group, representation):
    """Resolve inherited SegmentBase fields for one static period starting at zero."""
    if len(periods) != 1 or not re.fullmatch(r'PT0+(?:\.0+)?S', period.get('start', 'PT0S')):
        return None
    tag = '{urn:mpeg:dash:schema:mpd:2011}'
    attrs, init = {}, None
    for node in (root, period, group, representation):
        if any('byteRange' in base.attrib for base in node.findall(tag + 'BaseURL')):
            return None
        segment = node.find(tag + 'SegmentBase')
        if segment is not None:
            attrs.update(segment.attrib)
            child = segment.find(tag + 'Initialization')
            if child is not None:
                init = child
    if init is None or init.get('sourceURL') or not init.get('range') or not attrs.get('indexRange'):
        return None
    return dict(init=init.get('range'), index=attrs['indexRange'], pto=attrs.get('presentationTimeOffset', '0'),
                timescale=attrs.get('timescale', '1'))


def range_pair(text):
    match = re.fullmatch(r'(\d{1,12})-(\d{1,12})', text or '')
    if not match:
        raise ValueError('missing MPD byte range')
    first, last = map(int, match.groups())
    if first > last:
        raise ValueError('invalid MPD byte range')
    return first, last


def index_entry(index, file_start, total, target_ms, pto):
    """Select the latest clean access point at/before target; offsets reference the source file."""
    matches = [(s, e) for t, s, e in boxes(index) if t == b'sidx']
    if len(matches) != 1:
        raise ValueError('expected one SIDX')
    start, end = matches[0]
    version, _, scale = struct.unpack_from('>III', index, start)
    if version not in (0, 1 << 24) or not scale:
        raise ValueError('unsupported SIDX')
    fields = '>QQ' if version else '>II'
    clock, first_offset = struct.unpack_from(fields, index, start + 12)
    pos = file_start + end + first_offset
    at = start + 12 + struct.calcsize(fields)
    count = struct.unpack_from('>H', index, at + 2)[0]
    at += 4
    if not count or at + count * 12 != end:
        raise ValueError('incomplete SIDX')
    target_ticks = (Fraction(target_ms, 1000) + pto) * scale
    chosen = None
    first_clock = clock
    for size, duration, sap in struct.iter_unpack('>III', memoryview(index)[at:end]):
        if size >> 31 or not size or not duration or pos + size > total:
            raise ValueError('indirect or invalid SIDX reference')
        # SAP 1, at the beginning of this subsegment. Only independently playable starts qualify.
        if (clock <= target_ticks or (target_ms == 0 and clock == first_clock)) and sap == 0x90000000:
            origin = (Fraction(clock, scale) - pto) * 1000
            if origin >= 0:
                chosen = pos, int(origin)
        pos += size
        clock += duration
    if chosen is None or target_ticks >= clock:
        raise ValueError('target outside index')
    return chosen


class SuffixReader:
    """Expose initialization bytes followed by a verified range as one compact fMP4 stream."""
    def __init__(self, remote, init, offset, origin_ms):
        self.remote = remote
        self.init = init
        self.origin_ms = origin_ms
        self.total = len(init) + remote.total - offset
        self.position = 0

    def read(self, count):
        first = self.init[self.position:self.position + count] if self.position < len(self.init) else b''
        data = self.remote.read(count - len(first)) if len(first) < count else b''
        self.position += len(first) + len(data)
        return first + data if first else data

    def close(self):
        self.remote.close()


def open_suffix(remote, info, target_ms):
    """Read a bounded header, verify the same entity supports a nonzero range before committing."""
    first, last = range_pair(info['init'])
    index_first, index_last = range_pair(info['index'])
    if first != 0 or last >= index_first or index_last + 1 > MAX_HEADER:
        raise ValueError('unsupported initialization range')
    header = remote.read(index_last + 1)
    if len(header) != index_last + 1 or remote.total is None or not remote.has_strong_validator():
        raise ValueError('cannot verify indexed representation')
    init = header[:last + 1]
    moovs = [init[s-8:e] for typ, s, e in boxes(init) if typ == b'moov']
    if len(moovs) != 1:
        raise ValueError('expected one initialization moov')
    track = trak_info(moovs[0])
    if track['samples'] or track['stsd'][20:24] not in (b'avc1', b'avc3', b'mp4a'):
        raise ValueError('expected clear fragmented AAC or AVC')
    tr, end = kid(moovs[0], 8, len(moovs[0]), b'trak')
    if any(k == b'edts' for k, _, _ in boxes(moovs[0], tr, end)):
        raise ValueError('indexed playback with edit lists unsupported')
    scale, offset_ticks = int(info['timescale']), int(info['pto'])
    if scale <= 0 or offset_ticks < 0:
        raise ValueError('invalid SegmentBase timescale or offset')
    pto = Fraction(offset_ticks, scale)
    offset, origin = index_entry(header[index_first:index_last+1], index_first, remote.total, target_ms, pto)
    remote.close()
    remote.position = offset
    remote.strict_identity = True
    remote._open()
    suffix = SuffixReader(remote, init, offset, origin)
    # Reuse the verified header for adaptive video; ordinary seeking is unchanged.
    suffix.profile = dict(header=header, init=init, index_first=index_first, index_last=index_last,
                          pto=pto, track_scale=track['ts'], offset=offset)
    return suffix
