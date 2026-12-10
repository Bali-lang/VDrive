"""Yandex Music protocol adapter. Credentials remain in the worker's stdin.

Device flow follows Yandex ID documentation. Music endpoint shapes and signing
are adapted from MarshalX/yandex-music-api, see THIRD_PARTY_LICENSES.
"""
import base64
import datetime
import hashlib
import hmac
import json
import mmap
import os
import re
import time
import threading
import urllib.error
import urllib.parse
from transport import Web
from mp3 import Index, MP3Error
from media_metadata import enrich, prepare as prepare_metadata
from metadata_tags import MAX_TAG_BYTES
from flac import validate as validate_flac, FLACError

API = 'https://api.music.yandex.net'
OAUTH = 'https://oauth.yandex.ru'
# Public client constants, as published by yandex-music-api (not user secrets).
CLIENT_ID = '23cabbbdc6cd418abb4b39c32c41195d'
CLIENT_SECRET = '53bc75238f0c4d08a118e51fe9203300'
SIGN_KEY = b'kzqU4XhfCaY6B6JTHODeq5'
DESKTOP = 'YandexMusicDesktopAppWindows/5.95.0'
ANDROID = 'YandexMusicAndroid/24023621'
PAGE = 30
PERSONAL = {'premiere': ('recentTracks', 'Премьера'),
            'daily': ('daily', 'Плейлист дня'), 'stash': ('missedLikes', 'Тайник')}
MAX_TRACK = 256 * 1024 * 1024
MAX_MP3 = 64 * 1024 * 1024
RESERVE = 512 * 1024 * 1024


class MusicError(Exception):
    def __init__(self, message, code='API_ERROR'):
        super().__init__(message)
        self.code = code


def identifier(value, composite=False):
    value = str(value or '')
    if not re.fullmatch(r'\d{1,24}(?::\d{1,24})?' if composite else r'\d{1,24}', value):
        raise MusicError('Некорректный идентификатор.', 'BAD_REQUEST')
    return value


def session_id(value):
    value = str(value or '')
    if not re.fullmatch(r'[a-zA-Z0-9_.:-]{1,200}', value):
        raise MusicError('Некорректная сессия «Моей волны».', 'BAD_REQUEST')
    return value


def cover_url(value):
    if not isinstance(value, str) or not value.strip():
        return ''
    value = value.strip()
    if value.startswith('//'):
        value = 'https:' + value
    elif not value.startswith(('https://', 'http://')):
        value = 'https://' + value
    try:
        parts = urllib.parse.urlsplit(value)
        port = parts.port
    except ValueError:
        return ''
    if (parts.hostname not in ('avatars.yandex.net', 'avatars.mds.yandex.net', 'music-avatars.music.yandex.net',
                                'avatars.mds.yandex.ru', 'avatars.yandex.ru')
            or parts.username or parts.password or port not in (None, 443)):
        return ''
    path = parts.path.replace('%%x%%', '300x300').replace('%%', '300x300')
    query = re.sub(r'(^|&)([wh])=%%(?=&|$)', r'\1\2=300', parts.query)
    query = query.replace('%%x%%', '300x300').replace('%%', '300x300')
    return urllib.parse.urlunsplit(('https', parts.netloc, path, query, ''))


def item_cover(raw):
    cover = raw.get('cover')
    cover = cover if isinstance(cover, dict) else {}
    mosaic = cover.get('itemsUri')
    candidates = [raw.get('coverUri'), cover.get('uri')]
    if isinstance(mosaic, list):
        candidates.extend(mosaic)
    candidates.append(raw.get('ogImage'))
    for candidate in candidates:
        url = cover_url(candidate)
        if url:
            return url
    return ''


def item_data(raw, kind):
    if not isinstance(raw, dict):
        return {}
    nested = raw.get(kind)
    return raw if not nested else nested if isinstance(nested, dict) else {}


def objects(value):
    return [row for row in value if isinstance(row, dict)] if isinstance(value, list) else []


def nonnegative(value):
    if isinstance(value, bool):
        return 0
    try:
        return max(0, int(value or 0))
    except (TypeError, ValueError, OverflowError):
        return 0


def track(raw, liked=False):
    raw = item_data(raw, 'track')
    tid = str(raw.get('id') or '')
    if not re.fullmatch(r'\d{1,24}', tid):
        return None
    albums, artists = objects(raw.get('albums')), objects(raw.get('artists'))
    image = item_cover(raw)
    for album in albums:
        if image:
            break
        image = item_cover(album)
    return {'type': 'track', 'id': tid, 'title': str(raw.get('title') or 'Без названия'),
            'artist': ', '.join(str(a.get('name') or '') for a in artists),
            'durationMs': nonnegative(raw.get('durationMs')),
            'albumId': str(albums[0].get('id') or '') if albums else '',
            'albumTitle': str(albums[0].get('title') or '') if albums else '',
            'cover': image,
            'available': raw.get('available') is not False or raw.get('availableForPremiumUsers') is True,
            'liked': bool(liked), 'explicit': bool(raw.get('explicit')),
            'artistId': str(next((a.get('id') for a in artists if str(a.get('id', '')).isdigit()), ''))}


def container(raw, kind):
    raw = item_data(raw, kind)
    owner = raw.get('owner') if isinstance(raw.get('owner'), dict) else {}
    if kind == 'playlist':
        uid = identifier(owner.get('uid') or raw.get('uid'))
        cid = uid + ':' + identifier(raw.get('kind'))
        creator = owner.get('name') or owner.get('login') or ''
    else:
        cid = identifier(raw.get('id'))
        creator = ', '.join(str(a.get('name') or '') for a in objects(raw.get('artists')))
    return {'type': kind, 'id': cid, 'title': str(raw.get('title') or raw.get('name') or 'Без названия'),
            'artist': str(creator), 'cover': item_cover(raw),
            'count': nonnegative(raw.get('trackCount'))}


def catalog_container(raw, kind):
    try:
        return container(raw, kind)
    except MusicError as error:
        if error.code != 'BAD_REQUEST':
            raise
        return None


class BatchMetadata:
    """Supply enrich() with the authenticated /tracks row already fetched by the manager."""
    def __init__(self, web, item):
        self.web = web
        self.raw = {'id': item['id'], 'title': item.get('title'), 'coverUri': item.get('cover'),
                    'artists': [{'name': item.get('artist')}], 'albums': [{'title': item.get('albumTitle')}]}

    def request(self, path, form, timeout):
        return [self.raw] if path == '/tracks' and form.get('track-ids') == self.raw['id'] else []


class Provider:
    def __init__(self, credentials=None, settings=None, web=None):
        self.credentials = credentials or {}
        self.settings = settings or {}
        self.web = web or Web('socks5h://127.0.0.2:1065' if self.settings.get('network') == 'wireguard' else '')

    def request(self, path, params=None, form=None, body=None, desktop=False, timeout=None):
        headers = {'Accept': 'application/json', 'X-Yandex-Music-Client': DESKTOP if desktop else ANDROID}
        token = self.credentials.get('access_token')
        if token:
            headers['Authorization'] = 'OAuth ' + token
        url = API + path
        if params:
            url += '?' + urllib.parse.urlencode(params)
        data = None
        if form is not None:
            data = urllib.parse.urlencode(form).encode()
        if body is not None:
            data = json.dumps(body).encode()
            headers['Content-Type'] = 'application/json'
        try:
            options = {'timeout': timeout} if timeout is not None else {}
            raw, _ = self.web.read(url, data, headers, limit=12 * 1024 * 1024, **options)
            reply = json.loads(raw)
        except urllib.error.HTTPError as error:
            if error.code == 401:
                raise MusicError('Вход в Яндекс истёк. Подключите аккаунт заново.', 'AUTH_INVALID') from None
            if error.code == 403:
                raise MusicError('Яндекс не разрешил запрос. Проверьте аккаунт и подписку Плюс.', 'FORBIDDEN') from None
            if error.code == 451:
                raise MusicError('Яндекс Музыка недоступна для этого подключения.', 'REGION') from None
            if error.code == 429:
                raise MusicError('Слишком много запросов. Подождите и повторите.', 'RATE_LIMIT') from None
            raise MusicError('Яндекс не ответил на запрос: HTTP ' + str(error.code), 'HTTP_' + str(error.code)) from None
        if not isinstance(reply, dict):
            raise MusicError('Некорректный ответ Яндекс Музыки.')
        if reply.get('error'):
            name = (reply['error'].get('name') if isinstance(reply['error'], dict) else str(reply['error'])) or ''
            if 'unauthor' in name.lower():
                raise MusicError('Вход в Яндекс истёк. Подключите аккаунт заново.', 'AUTH_INVALID')
            raise MusicError('Яндекс отклонил запрос: ' + re.sub(r'[^\w .-]', '', name)[:90])
        return reply.get('result')

    def oauth(self, path, form):
        try:
            raw, _ = self.web.read(OAUTH + path, urllib.parse.urlencode(form).encode(), limit=128 * 1024)
        except urllib.error.HTTPError as error:
            raw = error.read(128 * 1024)
        try:
            result = json.loads(raw)
            if not isinstance(result, dict):
                raise ValueError()
            return result
        except (ValueError, TypeError):
            raise MusicError('Яндекс не вернул ответ для входа.', 'AUTH_ERROR') from None

    def auth_start(self, device):
        value = self.oauth('/device/code', {'client_id': CLIENT_ID, 'device_id': device,
                                           'device_name': 'ЯDrive — неофициальный клиент'})
        if not value.get('device_code') or not value.get('user_code'):
            raise MusicError('Яндекс не выдал код устройства. Повторите позже.', 'AUTH_ERROR')
        url = value.get('verification_uri_complete') or value.get('verification_url') or value.get('verification_uri')
        parts = urllib.parse.urlsplit(url or '')
        if parts.scheme != 'https' or parts.hostname not in ('ya.ru', 'oauth.yandex.ru', 'passport.yandex.ru', 'id.yandex.ru'):
            raise MusicError('Яндекс вернул неподдерживаемую страницу входа.', 'AUTH_ERROR')
        return {'device_code': value['device_code'], 'code': value['user_code'], 'url': url,
                'interval': max(5, int(value.get('interval') or 5)),
                'expires_in': min(1800, max(1, int(value.get('expires_in') or 300)))}

    def auth_poll(self, code):
        value = self.oauth('/token', {'grant_type': 'device_code', 'code': code,
                                     'client_id': CLIENT_ID, 'client_secret': CLIENT_SECRET})
        if value.get('access_token'):
            return {'state': 'signed_in', 'credentials': self.token(value)}
        state = {'authorization_pending': 'waiting', 'slow_down': 'slow_down',
                 'expired_token': 'expired', 'access_denied': 'denied'}.get(value.get('error'), 'error')
        return {'state': state}

    @staticmethod
    def token(value):
        return {'access_token': value['access_token'], 'refresh_token': value.get('refresh_token', ''),
                'expires_at': int(time.time() * 1000) + int(value.get('expires_in') or 31536000) * 1000}

    def auth_refresh(self):
        value = self.oauth('/token', {'grant_type': 'refresh_token', 'refresh_token': self.credentials.get('refresh_token', ''),
                                     'client_id': CLIENT_ID, 'client_secret': CLIENT_SECRET})
        if not value.get('access_token'):
            raise MusicError('Вход в Яндекс истёк. Подключите аккаунт заново.', 'AUTH_INVALID')
        return self.token(value)

    def profile(self):
        result = self.request('/account/status') or {}
        account = result.get('account') or {}
        uid = identifier(account.get('uid'))
        plus = result.get('plus') or {}
        return {'connected': True, 'uid': uid,
                'name': str(account.get('displayName') or account.get('fullName') or account.get('login') or 'Яндекс'),
                'plus': plus.get('hasPlus') if isinstance(plus.get('hasPlus'), bool) else None}

    def uid(self):
        if not self.credentials.get('access_token'):
            raise MusicError('Войдите в Яндекс, чтобы открыть музыку.', 'AUTH_REQUIRED')
        return identifier(self.credentials.get('uid') or self.profile()['uid'])

    def tracks(self, ids, liked=False, album_titles=False):
        if not ids:
            return []
        ids = [identifier(i, True) for i in ids[:PAGE]]
        result = self.request('/tracks', form={'track-ids': ','.join(ids), 'with-positions': 'true'}) or []
        by_id = {}
        for raw in result:
            item = track(raw, liked)
            if item:
                if album_titles:
                    item['albumTitle'] = item['albumTitle'][:512]
                by_id[item['id']] = item
        return [by_id[i.split(':')[0]] for i in ids if i.split(':')[0] in by_id]

    def liked_ids(self):
        """Only a complete library may be used to remove offline ownership."""
        uid = self.uid()
        result = self.request('/users/' + uid + '/likes/tracks')
        library = result.get('library', result) if isinstance(result, dict) else None
        rows = library.get('tracks') if isinstance(library, dict) else None
        incomplete = MusicError('Яндекс вернул неполный список любимых треков.', 'INCOMPLETE')
        if not isinstance(rows, list) or str(library.get('uid', uid)) != uid:
            raise incomplete
        for envelope in (library, result):
            pager = envelope.get('pager') or {}
            if (not isinstance(pager, dict) or envelope.get('complete') is False or envelope.get('partial')
                    or envelope.get('more') or envelope.get('hasMore') or envelope.get('nextPageToken')
                    or any(n is not None and n != len(rows) for n in
                           (envelope.get('trackCount'), envelope.get('total'), pager.get('total')))):
                raise incomplete
        ids = []
        for row in rows:
            if not isinstance(row, dict) or not re.fullmatch(r'[0-9]{1,24}', str(row.get('id', ''))):
                raise incomplete
            ids.append(str(row['id']))
        # Keep wire order for ties and for older responses without like timestamps.
        if rows and all(isinstance(row.get('timestamp'), str) for row in rows):
            try:
                times = [datetime.datetime.fromisoformat(row['timestamp'].replace('Z', '+00:00')).timestamp()
                         for row in rows]
            except (ValueError, OverflowError, OSError):
                pass
            else:
                ids = [ids[i] for i in sorted(range(len(ids)), key=times.__getitem__, reverse=True)]
        return {'ids': list(dict.fromkeys(ids)), 'complete': True}

    def browse(self, section, page=0, cid='', query='', kind='track'):
        try:
            page = min(10000, max(0, int(page)))
        except (TypeError, ValueError, OverflowError):
            raise MusicError('Некорректная страница.', 'BAD_REQUEST') from None
        offset = page * PAGE
        uid = self.uid()
        title, items, more = '', [], False
        if section == 'search':
            if kind not in ('track', 'album', 'artist', 'playlist'):
                raise MusicError('Неизвестный тип поиска.', 'BAD_REQUEST')
            query = str(query).strip()[:300]
            if not query:
                return {'items': [], 'more': False, 'page': page, 'section': section, 'title': 'Поиск'}
            result = self.request('/search', {'text': query, 'type': kind, 'page': page, 'nocorrect': 'false'}) or {}
            group = result.get(kind + 's') or {}
            if not isinstance(group, dict):
                raise MusicError('Яндекс вернул неподдерживаемый список поиска.', 'RESPONSE')
            rows = group.get('results') or []
            items = [track(r) if kind == 'track' else catalog_container(r, kind) for r in objects(rows)]
            more = (page + 1) * (nonnegative(group.get('perPage')) or PAGE) < nonnegative(group.get('total'))
            title = query
        elif section == 'personal':
            if cid not in PERSONAL:
                raise MusicError('Неизвестная персональная подборка.', 'BAD_REQUEST')
            source, title = PERSONAL[cid]
            if page == 0:
                result = self.request('/playlists/personal/' + source) or {}
                raw = result.get('data')
                if result.get('ready') is not False and isinstance(raw, dict):
                    try:
                        item = container(raw, 'playlist')
                    except MusicError:
                        item = None
                    if item and raw.get('available') is not False:
                        item['personalKey'] = cid
                        items = [item]
        elif section == 'liked':
            result = self.request('/users/' + uid + '/likes/tracks') or {}
            rows = (result.get('library') or result).get('tracks') or []
            page_rows = rows[offset:offset + PAGE]
            ids = [str(r['id']) + (':' + str(r['albumId']) if re.fullmatch(r'\d{1,24}', str(r.get('albumId', ''))) else '')
                   for r in objects(page_rows) if re.fullmatch(r'\d{1,24}', str(r.get('id', '')))]
            items = self.tracks(ids, liked=True)
            more, title = offset + PAGE < len(rows), 'Мне нравится'
        elif section == 'playlists':
            rows = self.request('/users/' + uid + '/playlists/list') or []
            items = [catalog_container(dict(r, owner=r.get('owner') or {'uid': uid}), 'playlist') for r in objects(rows[offset:offset + PAGE])]
            more, title = offset + PAGE < len(rows), 'Плейлисты'
        elif section == 'albums':
            rows = self.request('/users/' + uid + '/likes/albums', {'rich': 'true'}) or []
            if isinstance(rows, dict):
                rows = rows.get('albums') or []
            items = [catalog_container(r, 'album') for r in objects(rows[offset:offset + PAGE])]
            more, title = offset + PAGE < len(rows), 'Альбомы'
        elif section == 'playlist':
            pair = identifier(cid, True).split(':')
            if len(pair) != 2:
                raise MusicError('Некорректный плейлист.', 'BAD_REQUEST')
            owner, playlist = pair
            result = self.request('/users/' + owner + '/playlists/' + playlist) or {}
            rows = result.get('tracks') or []
            items = self.track_rows(rows[offset:offset + PAGE])
            more, title = offset + PAGE < len(rows), result.get('title') or 'Плейлист'
        elif section == 'album':
            result = self.request('/albums/' + identifier(cid) + '/with-tracks') or {}
            rows = [r for volume in result.get('volumes') or [] if isinstance(volume, list) for r in volume]
            items = self.track_rows(rows[offset:offset + PAGE])
            more, title = offset + PAGE < len(rows), result.get('title') or 'Альбом'
        elif section == 'artist':
            result = self.request('/artists/' + identifier(cid) + '/tracks', {'page': page, 'page-size': PAGE}) or {}
            rows = result.get('tracks') or []
            items = self.track_rows(rows)
            pager = result.get('pager') or {}
            more, title = (page + 1) * PAGE < nonnegative(pager.get('total') if isinstance(pager, dict) else 0), 'Исполнитель'
        else:
            raise MusicError('Неизвестный раздел.', 'BAD_REQUEST')
        value = {'section': section, 'page': page, 'items': [i for i in items if i], 'more': more, 'title': title}
        if section == 'liked':
            value['total'] = len(rows)
        return value

    def track_rows(self, rows):
        rows = [item_data(r, 'track') for r in objects(rows)]
        result = [track(r) if r.get('title') else None for r in rows]
        missing = [str(r['id']) for r, item in zip(rows, result)
                   if item is None and re.fullmatch(r'\d{1,24}', str(r.get('id', '')))]
        loaded = {i['id']: i for i in self.tracks(missing)} if missing else {}
        return [item or loaded.get(str(r.get('id'))) for r, item in zip(rows, result)]

    def like(self, tid, on):
        uid = self.uid()
        self.request('/users/' + uid + '/likes/tracks/' + ('add-multiple' if on else 'remove'),
                     form={'track-ids': identifier(tid)})
        return {'id': str(tid), 'on': bool(on)}

    def dislike(self, tid, on):
        self.request('/users/' + self.uid() + '/dislikes/tracks/' + ('add-multiple' if on else 'remove'),
                     form={'track-ids': identifier(tid)})
        return {'id': str(tid), 'on': bool(on)}

    def wave(self, radio='', queue=None, seed=''):
        self.uid()
        body = {'queue': [identifier(i, True) for i in (queue or [])[-100:]]}
        if radio:
            result = self.request('/rotor/session/' + session_id(radio) + '/tracks', body=body) or {}
        else:
            if seed and not re.fullmatch(r'(track|artist):\d{1,24}', str(seed)):
                raise MusicError('Неизвестный источник волны.', 'BAD_REQUEST')
            body.update(seeds=[seed or 'user:onyourwave'], includeTracksInResponse=True)
            result = self.request('/rotor/session/new', body=body) or {}
        if result.get('unknownSession'):
            raise MusicError('Сессия «Моей волны» завершилась. Запустите волну заново.', 'WAVE_EXPIRED')
        items = [track(r) for r in objects(result.get('sequence')) if r.get('track')]
        items = [i for i in items if i]
        if not items:
            raise MusicError('Яндекс не вернул треки «Моей волны». Повторите позже.', 'WAVE_EMPTY')
        active_session = result.get('radioSessionId') or radio
        if not active_session:
            raise MusicError('Яндекс не создал сессию «Моей волны».', 'WAVE_EMPTY')
        return {'session': active_session, 'batch': result.get('batchId'), 'items': items}

    def feedback(self, radio, event, tid='', elapsed=0, batch=None):
        if event not in ('radioStarted', 'trackStarted', 'trackFinished', 'skip'):
            raise MusicError('Некорректное событие.', 'BAD_REQUEST')
        value = {'type': event, 'timestamp': datetime.datetime.now(datetime.timezone.utc).isoformat()}
        if tid:
            value['trackId'] = identifier(tid)
        if event in ('skip', 'trackFinished'):
            value['totalPlayedSeconds'] = max(0, min(86400, float(elapsed) / 1000))
        body = {'event': value}
        if batch:
            body['batchId'] = str(batch)[:400]
        self.request('/rotor/session/' + session_id(radio) + '/feedback', body=body)
        return True

    def file_info(self, tid, quality='nq'):
        tid = identifier(tid)
        self.uid()
        if quality not in ('nq', 'lossless'):
            raise MusicError('Неизвестное качество.', 'BAD_REQUEST')
        codecs, transport = 'flac,mp3' if quality == 'lossless' else 'mp3', 'raw'
        stamp = int(time.time())
        message = str(stamp) + tid + quality + codecs.replace(',', '') + transport
        signature = base64.b64encode(hmac.new(SIGN_KEY, message.encode(), hashlib.sha256).digest()).decode().rstrip('=')
        result = self.request('/get-file-info', {'ts': stamp, 'trackId': tid, 'quality': quality,
                              'codecs': codecs, 'transports': transport, 'sign': signature}, desktop=True) or {}
        info = result.get('downloadInfo') or {}
        if info.get('quality') in ('preview', 'smart_preview'):
            raise MusicError('Для полного трека нужен доступ к Музыке в Яндекс Плюсе.', 'PLUS_REQUIRED')
        codec = info.get('codec')
        if codec not in codecs.split(',') or info.get('transport') != 'raw':
            raise MusicError('Яндекс не выдал совместимый MP3/FLAC-поток для этого трека.', 'FORMAT_UNAVAILABLE')
        urls = [info.get('url')] + (info.get('urls') or [])
        for url in urls:
            if isinstance(url, str) and urllib.parse.urlsplit(url).scheme == 'https':
                bitrate = info.get('bitrate')
                return {'url': url, 'codec': codec, 'quality': str(info.get('quality') or 'unknown'),
                        'requestedQuality': quality,
                        'losslessRequested': quality == 'lossless',
                        'bitrateKbps': bitrate if isinstance(bitrate, (int, float)) and 0 < bitrate <= 50000 else None,
                        'fallback': codec != 'flac' if quality == 'lossless' else bool(info.get('quality') and info['quality'] != quality)}
        raise MusicError('Яндекс не вернул адрес аудиопотока.', 'FORMAT_UNAVAILABLE')

    def download(self, tid, destination, quality='nq', budget_bytes=None, verified_track=None):
        if self.credentials.get('plus') is False:
            raise MusicError('Для загрузки полного трека нужен Яндекс Плюс.', 'PLUS_REQUIRED')
        if budget_bytes is not None and (type(budget_bytes) is not int or budget_bytes < 0):
            raise MusicError('Некорректный лимит загрузки.', 'BAD_REQUEST')
        tid = identifier(tid)
        lookup = BatchMetadata(self.web, verified_track) if isinstance(verified_track, dict) and verified_track.get('id') == tid else self
        ready, prepared = threading.Event(), []
        def metadata_job():
            try:
                prepared.append(prepare_metadata(lookup, tid, cover_url))
            finally:
                ready.set()
        # Metadata/CDN artwork must overlap audio download, never follow it as
        # two more round trips. A slow optional cover cannot stall valid music.
        info = self.file_info(tid, quality)
        url = info.pop('url')
        is_flac = info.get('codec') == 'flac'
        limit = MAX_TRACK if is_flac else MAX_MP3
        part = destination + '.part'
        parent = os.path.dirname(destination)
        count = 0
        began = time.monotonic()
        try:
            with self.web.open(url, timeout=20) as response:
                length = int(response.headers.get('Content-Length') or 0)
                if length > limit:
                    raise MusicError('Трек превышает лимит буфера '+str(limit//1048576)+' МиБ.', 'TRACK_TOO_LARGE')
                if budget_bytes is not None and length > budget_bytes:
                    return {'requiredBytes': length}
                stat = os.statvfs(parent)
                if stat.f_bavail * stat.f_frsize - length < RESERVE:
                    raise MusicError('Для буфера недостаточно свободного места.', 'STORAGE')
                metadata_started = not is_flac and (budget_bytes is None or isinstance(lookup, BatchMetadata) or
                                    length > 0 and length + min(MAX_MP3, length + MAX_TAG_BYTES) <= budget_bytes)
                if metadata_started:
                    threading.Thread(target=metadata_job, name='yamusic-metadata', daemon=True).start()
                fd = os.open(part, os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, 'O_NOFOLLOW', 0), 0o644)
                with os.fdopen(fd, 'wb', buffering=0) as output:
                    while True:
                        if time.monotonic() - began > 110:
                            raise MusicError('Загрузка трека заняла слишком много времени.', 'NETWORK')
                        chunk = response.read(128 * 1024)
                        if not chunk:
                            break
                        count += len(chunk)
                        if count > limit:
                            raise MusicError('Трек превышает лимит буфера '+str(limit//1048576)+' МиБ.', 'TRACK_TOO_LARGE')
                        if count == len(chunk):
                            correct = chunk.startswith(b'fLaC') if is_flac else (chunk.startswith(b'ID3') or any(chunk[i] == 255 and chunk[i+1] & 0xe0 == 0xe0 for i in range(min(4096, len(chunk)-1))))
                            if not correct:
                                raise MusicError('Формат аудио не совпадает с ответом Яндекса.', 'FORMAT_UNAVAILABLE')
                        # Chunked response without a trustworthy length. Measure the
                        # remainder without storing it, so at most one retry is needed.
                        if budget_bytes is not None and count > budget_bytes:
                            continue
                        stat = os.statvfs(parent)
                        if stat.f_bavail * stat.f_frsize - len(chunk) < RESERVE:
                            raise MusicError('Для буфера недостаточно свободного места.', 'STORAGE')
                        if output.write(chunk) != len(chunk):
                            raise MusicError('Не удалось полностью записать аудиотрек.', 'STORAGE')
                if not count or (length and length != count):
                    raise MusicError('Аудиотрек загрузился не полностью.', 'NETWORK')
                if budget_bytes is not None and count > budget_bytes:
                    return {'requiredBytes': count}
                if is_flac:
                    try:
                        media = validate_flac(part)
                    except (FLACError, RuntimeError, OSError) as error:
                        raise MusicError(str(error), 'FORMAT_UNAVAILABLE') from None
                    os.replace(part, destination)
                    info.update(sampleRate=media['sampleRate'], bitsPerSample=media['bitsPerSample'], channels=media['channels'],
                                measuredBitrateKbps=round(count * 8 / max(1, media['durationMs']), 1),
                                tagsApplied=False, metadataStatus='original')
                    return {'bytes': count, 'source': info, 'durationMs': media['durationMs']}
                try:
                    with open(part, 'rb') as stream, mmap.mmap(stream.fileno(), 0, access=mmap.ACCESS_READ) as mapped:
                        media = Index(mapped).info()
                except MP3Error as error:
                    raise MusicError(str(error), 'FORMAT_UNAVAILABLE') from None
                # Retagging temporarily needs both files. Near the cap, publish the
                # indexed original with its original tags and no second staging file.
                if budget_bytes is None or count + min(MAX_TRACK, count + MAX_TAG_BYTES) <= budget_bytes:
                    if metadata_started:
                        ready.wait(0.08)
                    text_only = prepare_metadata(lookup, tid, cover_url, with_cover=False) if isinstance(lookup, BatchMetadata) else {}
                    metadata = enrich(lookup, part, destination, tid, media['durationMs'], cover_url,
                                      prepared=prepared[0] if prepared else text_only)
                else:
                    os.replace(part, destination)
                    metadata = dict(bytes=count, tagsApplied=False, coverEmbedded=False, metadataStatus='original')
                info.update(measuredBitrateKbps=round(media['bitrate'] / 1000, 1), sampleRate=media['sampleRate'])
                info.update(tagsApplied=metadata['tagsApplied'], coverEmbedded=metadata['coverEmbedded'],
                            metadataStatus=metadata['metadataStatus'])
                return {'bytes': metadata['bytes'], 'source': info, 'durationMs': media['durationMs']}
        finally:
            try:
                os.unlink(part)
            except FileNotFoundError:
                pass

    def thumbnail(self, url):
        url = cover_url(url)
        if not url:
            raise MusicError('Обложка недоступна.', 'BAD_REQUEST')
        raw, _ = self.web.read(url, headers={'Accept': 'image/jpeg'}, limit=2 * 1024 * 1024)
        return base64.b64encode(raw).decode()
