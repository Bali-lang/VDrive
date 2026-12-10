# SPDX-License-Identifier: GPL-3.0-or-later
"""VK DASH media -> RideTube's growing H.264/index and playable audio prefix."""
import contextlib
from email.utils import parsedate_to_datetime
import hashlib
import http.client
import json
import os
import re
import shutil
import struct
import threading
import time
import urllib.error
import urllib.parse
import xml.etree.ElementTree as ET

from dash_seek import open_suffix, seek_metadata
from mp4_core import demux_video, flatten_m4a, fragment_samples, tags_udta, trak_info

RESERVE = 512 * 1024 * 1024
HEAD_MS = 30000              # fast startup/seek prefix
ADAPTIVE_HEAD_MS = 60000     # minimum for normal adaptive AAC, as in RideTube
STARTUP_GRACE_MS = 600       # maximum extra wait for a larger already-downloading prefix
NS = {'d': 'urn:mpeg:dash:schema:mpd:2011'}


def adaptive_head(available_ms, remaining, rate, elapsed_s, minimum):
    """Playback coverage versus the measured time to complete the current audio."""
    target = max(ADAPTIVE_HEAD_MS, minimum, 1500 * remaining / max(1, rate))
    if available_ms >= target:
        return target, 0
    # Do not hold a usable startup prefix while a long remaining track is fetched.
    time_to_target = (target - available_ms) * elapsed_s * 1000 / max(1, available_ms)
    grace = min(STARTUP_GRACE_MS, max(0, round(time_to_target)))
    return target, grace


def dash_streams(web, manifest_url, height, headers=None, adaptive=False):
    raw, _ = web.read(manifest_url, headers=headers, limit=4 * 1024 * 1024)
    root = ET.fromstring(raw)
    if root.tag != '{%s}MPD' % NS['d']:
        raise ValueError('VK не предложил совместимый поток DASH H.264/AAC')
    if root.attrib.get('type', 'static') != 'static':
        raise ValueError('Прямые эфиры пока не поддерживаются')
    video, audio = [], []

    def base(node, parent):
        child = node.find('d:BaseURL', NS)
        return urllib.parse.urljoin(parent, child.text.strip()) if child is not None and child.text else parent

    def protected(node):
        return node.find('d:ContentProtection', NS) is not None

    periods = root.findall('d:Period', NS)
    for period in periods:
        if protected(root) or protected(period):
            continue
        parent = base(period, base(root, manifest_url))
        for group in period.findall('d:AdaptationSet', NS):
            if protected(group):
                continue
            group_base = base(group, parent)
            for representation in group.findall('d:Representation', NS):
                if protected(representation):
                    continue
                attrs = dict(group.attrib, **representation.attrib)
                mime, codec = attrs.get('mimeType', ''), attrs.get('codecs', '')
                url = base(representation, group_base)
                if not url.startswith('https://') or url == manifest_url:
                    continue
                segment = representation.find('d:SegmentBase', NS)
                if segment is None:
                    segment = group.find('d:SegmentBase', NS)
                # SegmentBase points at one fragmented MP4, streamed without ffmpeg.
                if segment is None:
                    continue
                size = 0
                for prop in representation.findall('d:SupplementalProperty', NS):
                    if prop.attrib.get('schemeIdUri') == 'urn:vk-video:dash:size-bytes':
                        size = int(prop.attrib.get('value', 0))
                item = dict(url=url, bytes=size, bandwidth=int(attrs.get('bandwidth', 0)),
                            height=int(attrs.get('height', 0)), codec=codec)
                index = seek_metadata(root, periods, period, group, representation)
                if index:
                    item['seek_index'] = index
                if mime == 'video/mp4' and codec.startswith(('avc1', 'avc3')):
                    fps = attrs.get('frameRate', '30').split('/')
                    rate = float(fps[0]) / (float(fps[1]) if len(fps) > 1 else 1)
                    if rate <= 60:
                        item['fps'] = rate
                        video.append(item)
                elif mime == 'audio/mp4' and codec.startswith('mp4a.40.2'):
                    audio.append(item)
    if not audio or not video:
        raise ValueError('VK не предложил совместимый поток H.264/AAC')
    within = [v for v in video if 0 < v['height'] <= height]
    if not within:
        raise ValueError('Нет совместимой видеодорожки с разрешением до %dp.' % height)
    selected = max(within, key=lambda v: (v['height'], v['fps'] <= 30))
    if adaptive:
        compatible = [v for v in within if v.get('seek_index') and 0 < v['bandwidth'] and v['fps'] <= 30]
        if compatible:
            selected = dict(min(compatible, key=lambda v: (v['bandwidth'], v['height'])))
            selected['variants'] = sorted(compatible, key=lambda v: (v['bandwidth'], v['height']))
    normal = [a for a in audio if 0 < a['bandwidth'] <= 160000]
    sound = max(normal, key=lambda a: a['bandwidth']) if normal else min(audio, key=lambda a: a['bandwidth'])
    return selected, sound


class CacheSpaceError(ValueError):
    pass


class Budget:
    """Use available disk, accounting for audio copies and guarding actual writes."""
    def __init__(self, folder, streams=None, duration_s=0, reserve=RESERVE, growing_head=False):
        self.folder, self.reserve = folder, reserve
        self.audio_copies = 4 if growing_head else 3
        self.capacity = max(0, shutil.disk_usage(folder).free - reserve)
        self.expected = dict(zip(('video', 'audio'), (max(0, int(item.get('bytes', 0))) for item in streams))) if streams else {'video':0,'audio':0}
        fps = min(60, max(1, float(streams[0].get('fps', 30)))) if streams else 30
        self.index_bytes = max(0, int(float(duration_s or 0) * fps * 17)) + 32
        self.used, self.checked = 0, 0
        self.lock = threading.Lock()
        self.check_plan()

    def check_plan(self):
        video, audio = self.expected['video'], self.expected['audio']
        # Peak: raw audio + playable prefix + final audio; H264/index are separate.
        overhead = self.index_bytes + max(16 << 20, video // 100) if video or audio else 0
        needed = video + self.audio_copies * audio + overhead
        if needed > self.capacity:
            raise CacheSpaceError('Недостаточно места для ролика: требуется около %.1f ГБ, доступно %.1f ГБ. '
                                  'Выберите качество ниже или освободите место.' % (needed / (1 << 30), self.capacity / (1 << 30)))

    def register(self, kind, total):
        if kind not in self.expected or not total:
            return
        with self.lock:
            self.expected[kind] = int(total)
            self.check_plan()

    def check_free(self, count=0):
        if shutil.disk_usage(self.folder).free < self.reserve + max(0, count):
            raise CacheSpaceError('Недостаточно свободного места на MGU. Загрузка остановлена: резерв 512 МБ.')

    def add(self, count):
        with self.lock:
            self.used += count
            if self.used - self.checked >= 256 * 1024 or self.checked == 0:
                self.checked = self.used
                self.check_free(count)


class RangeReader:
    """One HTTP stream, resumed at its exact byte offset after a disconnect."""
    def __init__(self, web, url, headers=None, cancel=None, budget=None, stream=None):
        self.web, self.url = web, url
        self.headers = dict(headers or {}, **{'Accept-Encoding': 'identity'})
        self.cancel = cancel or threading.Event()
        self.budget = budget
        self.stream = stream
        self.response, self.total, self.validator = None, None, None
        self.position, self.retries = 0, 0
        self.strict_identity = False

    def has_strong_validator(self):
        if not self.response or not self.validator:
            return False
        if self.response.headers.get('ETag'):
            return bool(re.fullmatch(r'"[^"\x00-\x20\x7f]*"', self.validator))
        # A sufficiently older Last-Modified date can be a strong validator for If-Range (RFC 9110 §8.8.2.2).
        try:
            date = parsedate_to_datetime(self.response.headers.get('Date', ''))
            modified = parsedate_to_datetime(self.validator)
            return (date - modified).total_seconds() >= 60
        except (TypeError, ValueError, OverflowError):
            return False

    def close(self):
        if self.response is not None:
            self.response.close()
            self.response = None

    def _open(self, last=None):
        end = '' if last is None else str(last)
        headers = dict(self.headers, Range='bytes=' + str(self.position) + '-' + end)
        if self.validator:
            headers['If-Range'] = self.validator
        response = self.web.open(self.url, headers=headers, timeout=15)
        try:
            if response.status == 206:
                match = re.fullmatch(r'bytes (\d+)-(\d+)/(\d+)', response.headers.get('Content-Range', ''))
                if not match or int(match[1]) != self.position or int(match[2]) < self.position:
                    raise ValueError('CDN вернул неверный диапазон потока')
                total = int(match[3])
                if int(match[2]) >= total:
                    raise ValueError('CDN вернул неверный размер потока')
            elif response.status == 200 and self.position == 0:
                total = int(response.headers.get('Content-Length') or 0) or None
            else:
                raise ValueError('CDN не поддерживает продолжение потока')
            if self.total is not None and total != self.total:
                raise ValueError('CDN изменил поток во время загрузки')
            if self.budget:
                self.budget.register(self.stream, total)
            validator = response.headers.get('ETag') or response.headers.get('Last-Modified')
            if self.strict_identity and (validator != self.validator or response.status != 206 or
                    int(match[2]) != total - 1 or response.headers.get('Content-Encoding', 'identity').lower() != 'identity'):
                raise ValueError('CDN изменил индексированную дорожку')
            if self.validator and validator and self.validator != validator:
                raise ValueError('CDN изменил поток во время загрузки')
            self.validator = validator
            self.total, self.response = total, response
        except BaseException:
            response.close()
            raise

    def read(self, count):
        if count < 0 or count > 32 * 1024 * 1024:
            raise ValueError('Слишком большой фрагмент MP4')
        result = bytearray()
        while len(result) < count:
            if self.cancel.is_set():
                raise InterruptedError('Загрузка остановлена')
            if self.total is not None and self.position >= self.total:
                break
            try:
                if self.response is None:
                    self._open()
                try:
                    chunk = self.response.read(min(count - len(result), 64 * 1024))
                except http.client.IncompleteRead as exc:
                    chunk = exc.partial
                    self.close()
                    if not chunk:
                        raise OSError('Поток прерван') from exc
                if not chunk:
                    if self.total is None:
                        break
                    raise OSError('Поток прерван')
                if self.budget:
                    self.budget.add(len(chunk))
                self.position += len(chunk)
                if not result and len(chunk) == count:
                    return chunk
                result.extend(chunk)
            except (OSError, http.client.HTTPException) as exc:
                self.close()
                if self.retries >= 2:
                    raise OSError('Не удалось продолжить поток VK') from exc
                self.retries += 1
                if self.cancel.wait(0.2 * self.retries):
                    raise InterruptedError('Загрузка остановлена') from exc
        return bytes(result)


class AudioPrefixClock:
    """Count complete AAC samples as each fragment arrives, without converting the file."""
    def __init__(self):
        self.offset = 0
        self.track = None
        self.samples = iter(())
        self.pending = None
        self.fragment = 0
        self.next_dts = 0
        self.ticks = 0

    def read_ms(self, fd, limit):
        while True:
            if self.pending is None:
                self.pending = next(self.samples, None)
            while self.pending is not None:
                offset, size, dts, _, _, duration = self.pending
                if self.fragment + offset + size > limit:
                    return self.ticks * 1000 // self.track['ts']
                self.ticks += duration
                self.next_dts = dts + duration
                self.pending = next(self.samples, None)
            if self.offset + 8 > limit:
                break
            header = os.pread(fd, 16, self.offset)
            size, kind = struct.unpack_from('>I4s', header)
            if size == 1:
                if len(header) < 16:
                    break
                size = struct.unpack_from('>Q', header, 8)[0]
            if size == 0:
                # An open-ended final mdat has no following box.
                break
            if size < 8:
                raise ValueError('Некорректный блок аудио MP4')
            if kind in (b'moov', b'moof'):
                if self.offset + size > limit:
                    break
                box = os.pread(fd, size, self.offset)
                if kind == b'moov':
                    self.track = trak_info(box)
                    if self.track['samples']:
                        return None
                elif self.track:
                    self.fragment = self.offset
                    self.samples = fragment_samples(box, self.next_dts, self.track['trex'])
            self.offset += size
        return self.ticks * 1000 // self.track['ts'] if self.track else 0


WARM_LIMIT = 8 * 1024 * 1024


def audio_identity(reader):
    if not reader.total or reader.total > WARM_LIMIT or not reader.has_strong_validator():
        return None
    # ETags are scoped to a resource. Keep signed URLs out of the on-disk manifest.
    return [hashlib.sha256(reader.url.encode()).hexdigest(), reader.validator, reader.total]


def prepare_audio(web, audio, folder, item_id):
    if audio.get('bytes', 0) > WARM_LIMIT:
        return False
    reader = RangeReader(web, audio['url'], {'Referer': 'https://vkvideo.ru/'})
    with contextlib.closing(reader):
        reader._open()
        identity = audio_identity(reader)
        if not identity or reader.response.headers.get('Content-Encoding', 'identity').lower() != 'identity':
            return False
        reader.strict_identity = True
        budget = Budget(folder)
        budget.check_free(reader.total)
        with open(os.path.join(folder, 'audio.part'), 'xb') as out:
            while reader.position < reader.total:
                chunk = reader.read(min(65536, reader.total - reader.position))
                if not chunk:
                    raise ValueError('Incomplete audio preparation')
                budget.add(len(chunk))
                out.write(chunk)
    os.rename(os.path.join(folder, 'audio.part'), os.path.join(folder, 'audio.raw'))
    with open(os.path.join(folder, 'identity.part'), 'x') as out:
        json.dump([item_id, identity], out)
    os.rename(os.path.join(folder, 'identity.part'), os.path.join(folder, 'identity.json'))
    return True


def link_prepared(folder, source, item_id, reader):
    if not folder:
        return False
    try:
        with open(os.path.join(folder, 'identity.json')) as manifest:
            expected = json.load(manifest)
        if not isinstance(expected, list) or len(expected) != 2 or expected[0] != item_id:
            return False
        remote = getattr(reader, 'remote', reader)
        if remote.response is None:
            # Validate with a one-byte GET. On a miss, normal fetching still begins at zero.
            remote._open(last=0)
            try:
                identity = audio_identity(remote)
            finally:
                remote.close()
                remote.validator = remote.total = None
        else:
            identity = audio_identity(remote)
        if not identity or expected != [item_id, identity]:
            return False
        os.link(os.path.join(folder, 'audio.raw'), source)
        if os.stat(source).st_size == identity[2]:
            return True
        os.unlink(source)
    except (OSError, ValueError, http.client.HTTPException):
        pass
    return False


def fetch_dash(web, streams, folder, meta, emit, head_ms=HEAD_MS, resume_ms=0, window=False, prepared=None):
    """Start on complete audio.head.m4a + a growing video index, as RideTube does."""
    video, audio = streams
    cancel, errors = threading.Event(), []
    headers = {'Referer': 'https://vkvideo.ru/'}
    duration_ms = int(meta.get('duration_s', 0) * 1000)
    udta = tags_udta(meta.get('title'), meta.get('channel'), description=meta.get('controlMarker'))

    opened = {}
    indexed = False
    if window and all(x.get('seek_index') for x in streams):
        try:
            for name, stream in zip(('video', 'audio'), streams):
                initial = RangeReader(web, stream['url'], headers, cancel)
                opened[name] = initial
                opened[name] = open_suffix(initial, stream['seek_index'], resume_ms)
            indexed = True
        except (OSError, http.client.HTTPException, ValueError, struct.error, ZeroDivisionError):
            for reader in opened.values():
                reader.close()
            opened.clear()
    audio_origin = opened['audio'].origin_ms if indexed else 0
    video_origin = opened['video'].origin_ms if indexed else 0
    try:
        expected = streams
        if indexed:
            expected = [dict(stream, bytes=opened[name].total) for name, stream in zip(('video', 'audio'), streams)]
        duration_s = max(0, duration_ms - min(audio_origin, video_origin)) / 1000
        budget = Budget(folder, expected, duration_s, growing_head=window)
        if window:
            emit(ev='window', indexed=indexed, audioOriginMs=audio_origin, videoOriginMs=video_origin)
    except BaseException:
        for reader in opened.values():
            reader.close()
        raise

    def get_reader(name, stream):
        if indexed:
            # File-space budgeting already uses the local suffix size; the remote Content-Range is global.
            return opened[name]
        return RangeReader(web, stream['url'], headers, cancel, budget, stream=name)

    def video_job():
        reader = get_reader('video', video)
        if indexed and video.get('variants'):
            from adaptive_video import AdaptiveVideo, AdaptiveUnavailable
            try:
                reader = AdaptiveVideo(web, video, reader, headers, cancel, budget, emit)
            except AdaptiveUnavailable:
                emit(ev='quality', adaptive=False, height=video['height'], bandwidth=video['bandwidth'])
        with contextlib.closing(reader) as reader:
            def progress(ms, frames, count):
                emit(ev='video', ms=ms, frames=frames, bytes=count)
            frames, count, ms = demux_video(reader, folder, meta.get('duration_s', 0), progress, check_space=budget.check_free, origin_ms=video_origin)
            emit(ev='video', ms=ms, frames=frames, bytes=count, pct=100)

    def check_conversion_space(count):
        if cancel.is_set():
            raise InterruptedError('Загрузка остановлена')
        budget.check_free(count)

    def audio_job():
        source = os.path.join(folder, 'audio.src.m4a.part')
        prefix = os.path.join(folder, 'audio.head.m4a.part')
        started, attempt_at = time.monotonic(), 0
        clock = AudioPrefixClock()
        published_ms = 0
        have_adaptive = False

        def download_audio(reader):
            nonlocal clock, attempt_at, published_ms, have_adaptive
            with open(source, 'w+b', buffering=0) as output:
                while True:
                    chunk = reader.read(64 * 1024)
                    if not chunk:
                        break
                    budget.check_free(len(chunk))
                    output.write(chunk)
                    emit(ev='audio', pct=min(100, round(reader.position * 100 / reader.total)) if reader.total else 0)
                    if clock is None or reader.position - attempt_at < 128 * 1024 or reader.position == reader.total:
                        continue
                    attempt_at = reader.position
                    available_ms = clock.read_ms(output.fileno(), reader.position)
                    if available_ms is None:
                        clock = None  # A flat MP4 is playable from the complete file.
                        continue
                    rate = reader.position / max(time.monotonic() - started, 0.1)
                    remaining = max(0, (reader.total or audio.get('bytes', 0)) - reader.position)
                    grace = 0
                    if window and not resume_ms and not have_adaptive:
                        target, grace = adaptive_head(available_ms, remaining, rate,
                                                      time.monotonic() - started, head_ms)
                        if duration_ms:
                            target = min(target, duration_ms - audio_origin)
                        if available_ms >= target:
                            have_adaptive = True
                            grace = 0
                        elif not published_ms and available_ms >= head_ms:
                            target = head_ms  # playable immediately if the adaptive head stops arriving
                        else:
                            continue
                    elif window:
                        target = 2 * published_ms if published_ms else max(0, resume_ms-audio_origin) + head_ms
                    else:
                        target = max(0, resume_ms) + max(head_ms, 1500 * remaining / rate)
                    if duration_ms and not published_ms:
                        target = min(target, duration_ms - audio_origin)
                    if available_ms >= target:
                        size, ms = flatten_m4a(source, prefix, limit=reader.position, udta=udta,
                                               check_space=check_conversion_space)
                        os.replace(prefix, os.path.join(folder, 'audio.head.m4a'))
                        published_ms = ms
                        if not window:
                            clock = None
                        eta_ms = None
                        if reader.total and reader.total <= WARM_LIMIT and not resume_ms and rate > 0:
                            eta_ms = int(1000 * remaining / rate)
                        emit(ev='audio_head', ms=audio_origin + ms, bytes=size, etaMs=eta_ms, adaptiveGraceMs=grace)

        try:
            # A killed worker can leave the previous hardlink here during retry.
            with contextlib.suppress(FileNotFoundError):
                os.unlink(source)
            with contextlib.closing(get_reader('audio', audio)) as reader:
                warm = (not resume_ms and not audio_origin and
                        link_prepared(prepared, source, meta.get('id'), reader))
                if not warm:
                    download_audio(reader)
            final = os.path.join(folder, 'audio.m4a.part')
            count, duration = flatten_m4a(source, final, udta=udta, check_space=check_conversion_space)
            os.replace(final, os.path.join(folder, 'audio.m4a'))
            emit(ev='audio_ready', bytes=count, ms=audio_origin + duration)
        finally:
            for temporary in (source, prefix):
                try:
                    os.unlink(temporary)
                except FileNotFoundError:
                    pass

    def guarded(job):
        try:
            job()
        except Exception as exc:
            errors.append(exc)
            cancel.set()

    threads = [threading.Thread(target=guarded, args=(job,), daemon=True) for job in (audio_job, video_job)]
    for thread in threads:
        thread.start()
    for thread in threads:
        thread.join()
    if errors:
        raise errors[0]
    emit(ev='done')
