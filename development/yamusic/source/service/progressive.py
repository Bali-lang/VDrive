"""Incremental authenticated MP3/FLAC download for the PCM engine."""
import json
import http.client
import os
import re
import time
import urllib.error
from pathlib import Path
from provider import identifier, MusicError, MAX_TRACK, MAX_MP3, RESERVE
from mp3 import header, metadata
from flac import Meter as FLACMeter, FLACError


def atomic(path, value):
    temp = path + '.tmp-' + str(os.getpid())
    with open(temp, 'x', encoding='utf-8') as output:
        json.dump(value, output, separators=(',', ':'))
        output.flush()
    os.replace(temp, path)


class Meter:
    def __init__(self):
        self.data = bytearray()
        self.skip = 0
        self.frames = self.samples = self.rate = 0
        self.first = True

    def feed(self, chunk, final=False):
        if self.skip:
            size = min(self.skip, len(chunk))
            self.skip -= size
            chunk = chunk[size:]
        self.data.extend(chunk)
        at = 0
        while at < len(self.data):
            if self.first and self.data[at:at+3] == b'ID3':
                if len(self.data) - at < 10:
                    break
                raw = self.data[at:at+10]
                if raw[3] not in (2, 3, 4) or any(v & 128 for v in raw[6:10]):
                    raise MusicError('Повреждённый заголовок MP3.', 'FORMAT_UNAVAILABLE')
                size = 10 + sum(v << shift for v, shift in zip(raw[6:10], (21, 14, 7, 0)))
                if raw[3] == 4 and raw[5] & 16:
                    size += 10
                if size > 2 * 1024 * 1024:
                    raise MusicError('Слишком большой заголовок MP3.', 'FORMAT_UNAVAILABLE')
                available = len(self.data) - at
                self.skip = max(0, size - available)
                at += min(size, available)
                continue
            frame = header(self.data, at)
            if not frame:
                tail = self.data[at:]
                if tail[:3] == b'TAG' or tail[:8] == b'APETAGEX':
                    if len(tail) > 1024 * 1024:
                        raise MusicError('Повреждённые теги MP3.', 'FORMAT_UNAVAILABLE')
                    if final:
                        at = len(self.data)
                    break
                if len(tail) >= 4096 or final and tail and any(tail):
                    raise MusicError('Яндекс вернул повреждённый MP3.', 'FORMAT_UNAVAILABLE')
                break
            if self.rate and self.rate != frame['rate']:
                raise MusicError('MP3 меняет частоту внутри трека.', 'FORMAT_UNAVAILABLE')
            self.rate = frame['rate']
            if not self.first or not metadata(self.data, frame):
                self.samples += frame['samples']
                self.frames += 1
            self.first = False
            at += frame['size']
        if at:
            del self.data[:at]

    @property
    def ms(self):
        return self.samples * 1000 // self.rate if self.rate else 0


def stream(api, tid, destination, quality='nq', verified=None):
    tid = identifier(tid)
    if api.credentials.get('plus') is False:
        raise MusicError('Для полного трека нужен Яндекс Плюс.', 'PLUS_REQUIRED')
    complete, error, status = destination + '.done', destination + '.error', destination + '.json'
    count = length = 0
    info = api.file_info(tid, quality)
    url = info.pop('url')
    is_flac = info.get('codec') == 'flac'
    limit = MAX_TRACK if is_flac else MAX_MP3
    meter = FLACMeter() if is_flac else Meter()
    duration = int((verified or {}).get('durationMs') or 0)
    last_status = 0
    validator = None

    def publish(done=False):
        nonlocal last_status
        last_status = time.monotonic()
        if is_flac and meter.info:
            info.update({key: meter.info[key] for key in ('sampleRate', 'channels', 'bitsPerSample')})
        atomic(status, {'bytes': count, 'totalBytes': length, 'availableMs': meter.ms,
                        'durationMs': meter.info.get('durationMs') or duration if is_flac else duration,
                        'complete': done, 'source': info})

    fd = None
    try:
        fd = os.open(destination, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o644)
        for attempt in range(4):
            try:
                headers = {'Range': 'bytes=' + str(count) + '-'} if count else {}
                if count and validator:
                    headers['If-Range'] = validator
                with api.web.open(url, headers=headers, timeout=20) as response:
                    if count:
                        content_range = response.headers.get('Content-Range') or ''
                        match = re.fullmatch(r'bytes (\d+)-(\d+)/(\d+)', content_range)
                        if (getattr(response, 'status', 200) != 206 or not match or int(match[1]) != count
                                or int(match[2]) + 1 != int(match[3]) or length and int(match[3]) != length):
                            raise MusicError('Сервер не подтвердил продолжение загрузки.', 'NETWORK')
                        length = int(match[3])
                        incoming = response.headers.get('ETag') or response.headers.get('Last-Modified')
                        if validator and incoming and incoming != validator:
                            raise MusicError('Содержимое потока изменилось при восстановлении.', 'NETWORK')
                    else:
                        length = int(response.headers.get('Content-Length') or 0)
                        validator = response.headers.get('ETag') or response.headers.get('Last-Modified')
                        if validator and validator.startswith('W/'):
                            validator = response.headers.get('Last-Modified')
                    if length > limit:
                        raise MusicError('Трек превышает '+str(limit//1048576)+' МиБ.', 'TRACK_TOO_LARGE')
                    while True:
                        chunk = response.read(16384)
                        if not chunk:
                            break
                        if count + len(chunk) > limit:
                            raise MusicError('Трек превышает '+str(limit//1048576)+' МиБ.', 'TRACK_TOO_LARGE')
                        if length and count + len(chunk) > length:
                            raise MusicError('Размер потока изменился при загрузке.', 'NETWORK')
                        st = os.statvfs(os.path.dirname(destination))
                        if st.f_bavail * st.f_frsize - len(chunk) < RESERVE:
                            raise MusicError('Недостаточно места для буфера.', 'STORAGE')
                        try:
                            meter.feed(chunk)
                        except FLACError as failure:
                            raise MusicError(str(failure), 'FORMAT_UNAVAILABLE') from None
                        at = 0
                        while at < len(chunk):
                            wrote = os.write(fd, chunk[at:])
                            if wrote <= 0:
                                raise MusicError('Не удалось записать буфер.', 'STORAGE')
                            at += wrote
                        count += len(chunk)
                        if last_status == 0 or time.monotonic() - last_status >= .05:
                            publish()
                if not count or length and count != length:
                    raise OSError('incomplete response')
                try:
                    meter.feed(b'', final=True)
                except FLACError as failure:
                    raise MusicError(str(failure), 'FORMAT_UNAVAILABLE') from None
                if not meter.frames:
                    raise MusicError('В файле нет аудио.', 'FORMAT_UNAVAILABLE')
                os.fsync(fd)
                os.close(fd)
                fd = None
                publish(True)
                atomic(complete, {'bytes': count})
                return {'bytes': count, 'durationMs': meter.ms if is_flac and meter.ms else duration or meter.ms, 'source': info}
            except (OSError, urllib.error.URLError, http.client.HTTPException):
                if attempt == 3:
                    raise MusicError('Загрузка прервана. Проверьте подключение.', 'NETWORK') from None
                time.sleep((.2, 1, 3)[attempt])
                # A fresh signed address belongs to the same authenticated track.
                fresh = api.file_info(tid, quality)
                if fresh.get('codec') != info.get('codec') or fresh.get('quality') != info.get('quality'):
                    raise MusicError('Формат потока изменился при восстановлении.', 'NETWORK')
                url = fresh.pop('url')
        raise MusicError('Загрузка не завершена.', 'NETWORK')
    except Exception as failure:
        atomic(error, {'code': getattr(failure, 'code', 'NETWORK'), 'message': 'Не удалось продолжить загрузку трека.'})
        raise
    finally:
        if fd is not None:
            os.close(fd)
