# SPDX-License-Identifier: GPL-3.0-or-later
"""Switch aligned DASH video representations at independent segment boundaries."""
import contextlib
from fractions import Fraction
import http.client
import struct
import time

from dash_seek import open_suffix
from mp4_core import boxes

MAX_SEGMENT = 32 << 20


class AdaptiveUnavailable(ValueError):
    pass


def segments(profile, total):
    data = profile['header'][profile['index_first']:profile['index_last'] + 1]
    entries = [(s, e) for kind, s, e in boxes(data) if kind == b'sidx']
    if len(entries) != 1:
        raise ValueError('expected one SIDX')
    start, end = entries[0]
    version, _, scale = struct.unpack_from('>III', data, start)
    if version not in (0, 1 << 24) or not scale:
        raise ValueError('unsupported SIDX')
    fields = '>QQ' if version else '>II'
    clock, offset = struct.unpack_from(fields, data, start + 12)
    cursor = start + 12 + struct.calcsize(fields)
    count = struct.unpack_from('>H', data, cursor + 2)[0]
    cursor += 4
    if not count or cursor + count * 12 != end:
        raise ValueError('incomplete SIDX')
    at, result = profile['index_first'] + end + offset, []
    for size, duration, sap in struct.iter_unpack('>III', memoryview(data)[cursor:end]):
        if size >> 31 or not 0 < size <= MAX_SEGMENT or not duration or sap != 0x90000000 or at + size > total:
            raise ValueError('non-independent DASH segment')
        begin = Fraction(clock, scale) - profile['pto']
        if begin < 0:
            raise ValueError('negative DASH time')
        result.append((at, size, begin, Fraction(duration, scale)))
        at += size
        clock += duration
    return result


class BandwidthChoice:
    """Measured transfer rate, immediate downshift and two-sample upshift."""
    def __init__(self, variants):
        self.variants = variants
        self.rate = None
        self.up = 0

    def choose(self, current, count, elapsed, pending=None):
        measured = 8 * count / max(elapsed, .001)
        self.rate = measured if self.rate is None else .65 * self.rate + .35 * measured
        budget = .70 * min(measured, self.rate)
        best = 0
        for i, item in enumerate(self.variants):
            if item['stream']['bandwidth'] <= budget:
                best = i
        if best < current:
            self.up = 0
            return best
        if pending is not None and current < pending <= best:
            return pending
        if best > current:
            self.up += 1
            if self.up >= 2:
                self.up = 0
                return min(current + 1, best)
        else:
            self.up = 0
        return current


class AdaptiveVideo:
    def __init__(self, web, video, first, headers, cancel, budget, emit):
        from streaming import RangeReader
        self.cancel, self.emit = cancel, emit
        self.buffer = b''
        self.position, self.active, self.next = 0, None, 0
        self.closed = False
        base = first.profile
        try:
            base_entries = segments(base, first.remote.total)
        except (ValueError, struct.error) as error:
            raise AdaptiveUnavailable(str(error)) from error
        signature = [(row[2], row[3]) for row in base_entries]
        begin = next(i for i, row in enumerate(base_entries) if row[0] == base['offset'])
        self.index = begin
        self.variants = [dict(stream=video, profile=base, rows=base_entries, remote=first.remote)]
        first.close()
        for stream in video['variants']:
            if stream['url'] == video['url']:
                continue
            remote = RangeReader(web, stream['url'], headers, cancel)
            try:
                candidate = open_suffix(remote, stream['seek_index'], int(base_entries[begin][2] * 1000))
                profile = candidate.profile
                rows = segments(profile, remote.total)
                # Keep one timebase/fps so the existing index and decoder clock stay continuous.
                if profile['track_scale'] != base['track_scale'] or stream['fps'] != video['fps'] or \
                        [(r[2], r[3]) for r in rows] != signature:
                    continue
                self.variants.append(dict(stream=stream, profile=profile, rows=rows, remote=remote))
            except (OSError, ValueError, http.client.HTTPException, struct.error, ZeroDivisionError):
                pass
            finally:
                remote.close()
        self.variants.sort(key=lambda v: v['stream']['bandwidth'])
        self.choice = BandwidthChoice(self.variants)
        self.total = sum(max(v['rows'][i][1] for v in self.variants) for i in range(begin, len(base_entries)))
        self.total += max(len(v['profile']['init']) for v in self.variants) * (len(base_entries) - begin)
        budget.register('video', self.total)

    def _segment(self):
        if self.index >= len(self.variants[0]['rows']):
            return False
        if self.cancel.is_set():
            raise InterruptedError('Загрузка остановлена')
        selected = self.next
        while True:
            variant = self.variants[selected]
            remote = variant['remote']
            at, size, begin, duration = variant['rows'][self.index]
            started = time.monotonic()
            try:
                if remote.position != at:
                    remote.close()
                    remote.position = at
                remote.strict_identity = True
                data = remote.read(size)
                if len(data) != size:
                    raise OSError('Неполный сегмент видео')
                break
            except (OSError, ValueError, http.client.HTTPException):
                remote.close()
                if self.cancel.is_set() or selected == 0:
                    raise
                selected -= 1
        changed = self.active != selected
        if changed:
            if self.active is not None:
                self.variants[self.active]['remote'].close()
            self.buffer = variant['profile']['init'] + data
            self.emit(ev='quality', adaptive=len(self.variants) > 1,
                      height=variant['stream']['height'], bandwidth=variant['stream']['bandwidth'])
        else:
            self.buffer = data
        self.active = selected
        self.next = self.choice.choose(selected, size, time.monotonic() - started)
        self.index += 1
        return True

    def read(self, count):
        if not 0 <= count <= MAX_SEGMENT:
            raise ValueError('Слишком большой фрагмент MP4')
        if not count:
            return b''
        parts = []
        remaining = count
        while remaining:
            if not self.buffer and not self._segment():
                break
            view = memoryview(self.buffer)
            take = min(remaining, len(view))
            parts.append(view[:take])
            remaining -= take
            # A header read should not copy the entire unread segment.
            self.buffer = view[take:] if take < len(view) else b''
        self.position += count - remaining
        return b''.join(parts)

    def close(self):
        if not self.closed:
            self.closed = True
            for variant in self.variants:
                with contextlib.suppress(Exception):
                    variant['remote'].close()
