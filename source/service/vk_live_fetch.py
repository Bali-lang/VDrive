#!/usr/bin/env python3
"""Stream a verified muxed H.264/AAC VK HLS rendition to the decoder pipe."""
import http.client
import re
import sys
import time
import urllib.error
import urllib.parse

PLAYLIST_LIMIT = 1024 * 1024
SEGMENT_LIMIT = 12 * 1024 * 1024
ATTR = re.compile(r'([A-Z0-9-]+)=("[^"]*"|[^,]*)')


class LiveError(ValueError):
    """Messages are safe for the UI and contain no signed URLs."""


def error_event(exc):
    # Exception strings and request arguments may contain a signed CDN URL.
    # Record only type, numeric status and code locations for unexpected errors.
    import os
    import traceback
    reason = getattr(exc, 'reason', None)
    cause = exc.__cause__
    message = str(exc) if isinstance(exc, LiveError) else 'Не удалось загрузить прямой эфир VK'
    if isinstance(exc, urllib.error.HTTPError):
        message = 'Сервер эфира VK вернул HTTP %d' % exc.code
    elif isinstance(exc, (urllib.error.URLError, TimeoutError, ConnectionError)):
        message = 'Сетевая ошибка эфира VK - ' + type(reason if reason is not None else exc).__name__
    return dict(ev='error', message=message[:240], exception=type(exc).__name__,
                reason=type(reason).__name__ if reason is not None else None,
                errno=getattr(reason, 'errno', None) or getattr(exc, 'errno', None),
                http=exc.code if isinstance(exc, urllib.error.HTTPError) else None,
                cause=type(cause).__name__ if cause else None,
                exit=getattr(cause, 'returncode', None),
                trace=[dict(file=os.path.basename(t.filename), function=t.name, line=t.lineno)
                       for t in traceback.extract_tb(exc.__traceback__)[-4:]])


def live_info(item):
    state = item.get('live_status')
    if state in ('waiting', 'upcoming', 'is_upcoming'):
        raise LiveError('Трансляция ещё не началась')
    if state in ('finished', 'ended', 'postlive', 'was_live'):
        return None
    if not (state in ('started', 'is_live') or item.get('is_live') or item.get('type') == 'live'):
        return None
    manifest = (item.get('files') or {}).get('hls_live')
    if not isinstance(manifest, str) or not manifest.startswith('https://'):
        raise LiveError('VK не предоставил HLS для этого эфира')
    return dict(is_live=True, live_status='is_live', duration=0, formats=[],
                title=item.get('title') or 'Прямой эфир VK', hls_manifest=manifest)


def _read_resource(web, url, limit, timeout=10):
    headers = {'Referer':'https://vkvideo.ru/'}
    with web.open(url, headers=headers, timeout=timeout) as response:
        base = response.geturl()
        if urllib.parse.urlsplit(url).scheme == 'https' and urllib.parse.urlsplit(base).scheme != 'https':
            raise LiveError('Небезопасное перенаправление эфира')
        length = response.headers.get('Content-Length')
        expected = int(length) if length and length.isdecimal() else None
        if expected is not None and expected > limit:
            raise LiveError('Слишком большой ответ сервера эфира')
        data = bytearray()
        deadline = time.monotonic() + 2 * timeout
        while len(data) <= limit:
            block = response.read1(min(65536, limit + 1 - len(data)))
            if not block:
                if expected is not None and len(data) != expected:
                    raise http.client.IncompleteRead(bytes(data), expected - len(data))
                return bytes(data), base
            data.extend(block)
            if time.monotonic() > deadline:
                raise LiveError('Превышено время загрузки эфира')
    raise LiveError('Слишком большой ответ сервера эфира')


def read_resource(web, url, limit):
    # Idempotent playlist/segment reads in the selected source. The three
    # retries use ExoPlayer's default HLS delay (0, 1, 2 s). A 401/403
    # goes directly to signed-manifest renewal without retrying this URI.
    for attempt in range(4):
        try:
            return _read_resource(web, url, limit)
        except urllib.error.HTTPError as error:
            if error.code not in (408, 429, 500, 502, 503, 504) or attempt == 3:
                raise
        except (TimeoutError, ConnectionError, urllib.error.URLError, http.client.IncompleteRead):
            if attempt == 3:
                raise
        if attempt:
            time.sleep(attempt)


def playlist(web, url, probe=False):
    data, base = (_read_resource(web, url, PLAYLIST_LIMIT, timeout=2) if probe
                  else read_resource(web, url, PLAYLIST_LIMIT))
    lines = [line.strip() for line in data.decode('utf-8-sig').splitlines() if line.strip()]
    if not lines or lines[0] != '#EXTM3U':
        raise LiveError('VK вернул неверный список HLS')
    return lines, base


def attributes(line):
    return {key:value.strip('"') for key,value in ATTR.findall(line.partition(':')[2])}


def renditions(lines, base, height):
    groups = {}
    for line in lines:
        if line.startswith('#EXT-X-MEDIA:'):
            attrs = attributes(line)
            if attrs.get('TYPE') == 'AUDIO':
                groups.setdefault(attrs.get('GROUP-ID'), []).append(attrs)
    choices = []
    for idx, line in enumerate(lines):
        if not line.startswith('#EXT-X-STREAM-INF:'):
            continue
        attrs = attributes(line)
        resolution = re.fullmatch(r'\d+x(\d+)', attrs.get('RESOLUTION', ''))
        if not resolution or int(resolution[1]) > height:
            continue
        codecs = attrs.get('CODECS', '').lower()
        if codecs and not (('avc1' in codecs or 'avc3' in codecs) and 'mp4a' in codecs):
            continue
        if attrs.get('AUDIO') and not any(not item.get('URI') for item in groups.get(attrs['AUDIO'], [])):
            continue
        if idx + 1 < len(lines) and not lines[idx+1].startswith('#'):
            choices.append((int(resolution[1]), int(attrs['BANDWIDTH']) if attrs.get('BANDWIDTH','').isdigit() else 0, urllib.parse.urljoin(base,lines[idx+1])))
    return sorted(choices, reverse=True)


def variants(lines, base, height):
    return [entry[2] for entry in renditions(lines, base, height)]


def segment_window(lines, base):
    start, target, entries, duration, gap = 0, 0, [], None, False
    for line in lines:
        if line.startswith('#EXT-X-MEDIA-SEQUENCE:'):
            start = int(line.split(':',1)[1])
        elif line.startswith('#EXT-X-TARGETDURATION:'):
            target = int(line.split(':',1)[1])
        elif line.startswith('#EXTINF:'):
            duration = float(line.split(':',1)[1].split(',')[0])
        elif line.startswith('#EXT-X-KEY:') and attributes(line).get('METHOD') != 'NONE':
            raise LiveError('Шифрование этого варианта эфира не поддерживается')
        elif line.startswith(('#EXT-X-MAP:', '#EXT-X-BYTERANGE:', '#EXT-X-I-FRAMES-ONLY')):
            raise LiveError('Этот вариант эфира требует другого формата декодера')
        elif line == '#EXT-X-GAP':
            gap = True
        elif not line.startswith('#'):
            if duration is None or not 0 < duration <= 120:
                raise LiveError('Некорректная длительность сегмента эфира')
            entries.append((urllib.parse.urljoin(base,line), duration, gap))
            duration, gap = None, False
    if not 0 < target <= 120 or start < 0:
        raise LiveError('Некорректное окно эфира')
    return start, target, entries, '#EXT-X-ENDLIST' in lines


def psi_sections(data, pid):
    section = bytearray()
    for offset in range(0, min(len(data),188*2000),188):
        packet = data[offset:offset+188]
        if packet[0] != 0x47:
            raise LiveError('VK вернул повреждённый MPEG-TS')
        if ((packet[1] & 31) << 8 | packet[2]) != pid or not packet[3] & 16:
            continue
        pos = 5 + packet[4] if packet[3] & 32 else 4
        if pos >= 188:
            continue
        if packet[1] & 64:
            pos += 1 + packet[pos]
            section.clear()
        elif not section:
            continue
        section.extend(packet[pos:])
        if len(section) >= 3:
            size = 3 + ((section[1] & 15) << 8 | section[2])
            if size <= len(section):
                yield bytes(section[:size])
                section.clear()


def check_codecs(data):
    if len(data) < 376 or len(data) % 188 or data[0] != 71 or data[188] != 71:
        raise LiveError('Для эфира нужен совмещённый MPEG-TS с H.264 и AAC')
    pat = next((s for s in psi_sections(data, 0) if s[0] == 0), b'')
    for i in range(8,len(pat)-7,4):
        if pat[i:i+2] == b'\0\0':
            continue
        pid = (pat[i+2] & 31) << 8 | pat[i+3]
        for pmt in psi_sections(data, pid):
            if len(pmt) < 16 or pmt[0] != 2:
                continue
            pos = 12 + ((pmt[10] & 15) << 8 | pmt[11])
            streams = set()
            while pos + 5 <= len(pmt)-4:
                streams.add(pmt[pos])
                pos += 5 + ((pmt[pos+3] & 15) << 8 | pmt[pos+4])
            if 0x1b in streams and streams.intersection((0x0f, 0x11)):
                return
    raise LiveError('В варианте VK не найдены совместные дорожки H.264 и AAC')


def fetch_live(web, master, height, output, renew=None):
    # Renew expiring CDN signatures without replaying already emitted sequences.
    position = {'next':None, 'emitted':False}
    last_renew = None
    while True:
        try:
            return stream_master(web, master, height, output, position)
        except urllib.error.HTTPError as error:
            if error.code not in (401,403) or not renew:
                raise
            now = time.monotonic()
            if last_renew is not None and now - last_renew < 30:
                raise LiveError('VK отклонил обновлённую ссылку на эфир') from None
            last_renew = now
            master = renew()


def stream_master(web, master, height, output, position):
    lines, base = playlist(web, master)
    if not any(line.startswith('#EXT-X-STREAM-INF:') for line in lines):
        return stream_media(web, master, lines, base, output, position)
    adaptive = height == 'auto'
    levels = renditions(lines, base, 720 if adaptive else height)
    if adaptive:
        levels.reverse()
    candidates = levels
    if adaptive and position['emitted']:
        # A refreshed signature must resume the same rendition mid-window.
        candidates = [row for row in levels if row[:2] == position.get('level')]

    if not candidates:
        raise LiveError('Нет совместного эфира H.264/AAC выбранного качества')
    ladder = [row for row in levels if row[1] > 0] if adaptive else []
    for level in candidates:
        media = level[2]
        try:
            lines, base = playlist(web, media)
            position['level'] = level[:2]
            choices = ladder if len(ladder) > 1 and level in ladder else None
            return stream_media(web, media, lines, base, output, position, choices)
        except LiveError:
            if position['emitted'] or level == candidates[-1]:
                raise


def aligned_segment(web, media, seq, duration, output):
    try:
        lines, base = playlist(web, media, probe=True)
        start, _, entries, _ = segment_window(lines, base)
        if not start <= seq < start + len(entries):
            return None
        url, seconds, gap = entries[seq-start]
        if gap or abs(seconds-duration) > .1:
            return None
        started = time.monotonic()
        data, _ = _read_resource(web, url, SEGMENT_LIMIT, timeout=2)
        elapsed = time.monotonic() - started
        check_codecs(data)
        if output.aligned(data):
            return lines, base, data, elapsed
    except (LiveError, OSError, http.client.HTTPException, ValueError):
        pass
    return None


def stream_media(web, media, lines, base, output, position, ladder=None):
    prefetched = None
    if ladder:
        from adaptive_video import BandwidthChoice
        current = next(i for i, row in enumerate(ladder) if row[2] == media)
        choice = BandwidthChoice([{'stream': {'bandwidth': row[1]}} for row in ladder])
        desired = current
    next_seq = position['next']
    last_progress = time.monotonic()
    while True:
        loaded = time.monotonic()
        start, target, entries, ended = segment_window(lines, base)
        if next_seq is None:
            if hasattr(output,"history"): output.history(sum(e[1] for e in entries))
            next_seq = start
            if not ended:
                delay = 0
                for idx in reversed(range(len(entries))):
                    delay += entries[idx][1]
                    next_seq = start + idx
                    if delay >= max(3 * target,getattr(output,'history_seconds',0)):
                        break
        next_seq = max(next_seq,start)
        switched = False
        progressed = False
        for seq in range(next_seq,start+len(entries)):
            url, duration, gap = entries[seq-start]
            if not gap:
                if ladder and desired != current and output.count == 0 and prefetched is None:
                    candidate = aligned_segment(web, ladder[desired][2], seq, duration, output)
                    if candidate:
                        lines, base, data, elapsed = candidate
                        prefetched = (data, elapsed)
                        del candidate
                        current = desired
                        position['level'] = ladder[current][:2]
                        media = ladder[current][2]
                        switched = True
                        break
                    desired = current
                try:
                    if prefetched is None:
                        started = time.monotonic()
                        data, _ = read_resource(web,url,SEGMENT_LIMIT)
                        elapsed = time.monotonic() - started
                    else:
                        data, elapsed = prefetched
                        prefetched = None
                except urllib.error.HTTPError as e:
                    if e.code in (404,410,500,502,503,504) and not ended:
                        break
                    raise
                check_codecs(data)
                position['emitted'] = True
                if hasattr(output,'segment'):
                    output.segment(data,duration,seq,target)
                else:
                    output.write(data)
                    output.flush()
                if ladder:
                    desired = choice.choose(current, len(data), elapsed, desired)
                    if desired < current and output.clock - output.start >= 8:
                        output.seal()
                last_progress = time.monotonic()
            next_seq = seq+1
            position['next'] = next_seq
            progressed = True
        if switched:
            continue
        if ended and next_seq >= start+len(entries):
            return
        if time.monotonic()-last_progress > max(30,4*target):
            raise LiveError('Сервер VK перестал обновлять эфир')
        time.sleep(max(0, loaded + target*(1 if progressed else 0.5) - time.monotonic()))
        lines, base = playlist(web,media)


def main():
    import json
    import os
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    from backend import Provider
    args = sys.argv[1:]
    if not (3 <= len(args) <= 6 and re.fullmatch(r'-?\d+_\d+', args[1]) and args[2] in ('360', '480', '720', 'auto')):
        raise LiveError('Некорректные параметры эфира')
    config, video_id, height = args[:3]
    height = height if height == 'auto' else int(height)
    folder, marker, cursor = (args[3:] + [None, None, None])[:3]
    if (marker is not None and not re.fullmatch(r'VK-Ride-[a-f0-9]{32}', marker)) or (
            cursor is not None and cursor != '--playback-cursor'):
        raise LiveError('Некорректные параметры эфира')
    with open(config, encoding='utf-8') as settings:
        provider = Provider(json.load(settings))
    def manifest():
        rows = provider.site('video.get', {'videos':video_id}).get('items') or []
        info = live_info(rows[0]) if rows else None
        if info and folder is not None:
            windows.title=str(info.get('title') or '')[:240]
            windows.artist=str(rows[0].get('owner_name') or rows[0].get('author_name') or 'VK Видео')[:200]
        if not info:
            raise LiveError('Трансляция недоступна или уже завершилась')
        return info['hls_manifest']

    if folder is not None:
        from live_windows import Windows
        windows=Windows(folder)
        if marker is not None:
            windows.marker = marker
        if cursor is not None:
            windows.playback_cursor = windows.folder / 'playback-window'
        fetch_live(provider.web,manifest(),height,windows,renew=manifest)
        windows.finish()
    else:
        fetch_live(provider.web,manifest(),720 if height == 'auto' else height,sys.stdout.buffer,renew=manifest)


if __name__ == '__main__':
    try:
        main()
    except BrokenPipeError:
        sys.exit(0)
    except Exception as exc:
        import json
        print(json.dumps(error_event(exc), ensure_ascii=False), flush=True)
        print(str(exc) if isinstance(exc,LiveError) else 'Не удалось загрузить прямой эфир VK', file=sys.stderr)
        sys.exit(1)
