#!/usr/bin/env python3
"""One unprivileged VK request. Input/output are bounded JSON over pipes."""
import base64
import hashlib
import hmac
import json
import os
import re
import sys
import urllib.parse
import urllib.error

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from library import load, reference
from transport import Web, UA
import catalog
import vk_auth

API_VERSION = '5.199'
MAX_INPUT = 64 * 1024


class VKError(Exception):
    def __init__(self, message, code=None):
        super().__init__(message)
        self.code = code


def clean_error(error):
    text = str(error)
    if any(fragment in text.lower() for fragment in
           ('temporary failure in name resolution', 'name or service not known', 'uplink dns:')):
        return 'Не удалось определить адрес VK. Проверьте интернет или выберите WireGuard.'
    text = re.sub(r'https?://\S+', '[адрес]', text)
    text = re.sub(r'vk1\.[A-Za-z0-9_.-]+', '[токен]', text)
    return text[:400]


CATEGORY_PATHS = {'music':'/music', 'tv':'/tvchannels', 'kids':'/for_kids',
                  'movies':'/movies_serials', 'shows':'/tvshow', 'sport':'/sport', 'live':'/lives'}
# Public VK publisher IDs, used when the corresponding showcase is unavailable.
PUBLISHERS = {'tv': ((-25380626, 'Первый канал'), (-28658784, 'НТВ')),
              'kids': ((-21665793, 'Смешарики'), (-73154028, 'Союзмультфильм')),
              'movies': ((-20286388, 'Мосфильм'),)}


class Provider:
    def __init__(self, settings=None, web=None):
        self.settings = settings or {}
        self.web = web or Web(self.settings.get('proxy', ''))
        self.guest_token = None

    def guest(self, method, params=None, page=None):
        """Use a fresh anonymous session issued by VK Video's own web page.

        No application credentials or pre-recorded bearer tokens are shipped.
        This is the public website API, and can change independently of VK API.
        """
        if not self.guest_token:
            candidates = [page] if page else ['https://vkvideo.ru/', 'https://vkvideo.ru/video-1_1']
            for candidate in candidates:
                raw, headers = self.web.read(candidate, limit=4 * 1024 * 1024)
                html = raw.decode(headers.get_content_charset() or 'utf-8', errors='replace')
                match = re.search(r'\bwebToken\s*:\s*(\{[^{}]{1,12000}\})', html)
                if not match:
                    continue
                session = json.loads(match.group(1))
                if session.get('is_anonym') and isinstance(session.get('access_token'), str):
                    self.guest_token = session['access_token']
                    break
            if not self.guest_token:
                raise VKError('VK не выдал гостевую сессию. Повторите попытку или подключите аккаунт.')
        reply = self.web.json('https://api.vkvideo.ru/method/' + method,
                              dict(params or {}, access_token=self.guest_token, v='5.251'))
        if 'error' in reply:
            code = reply['error'].get('error_code')
            if code in (5, 1117):
                self.guest_token = None
            raise VKError({5: 'Гостевая сессия VK истекла. Повторите попытку.',
                           6: 'VK ограничил запросы. Подождите немного.',
                           14: 'VK просит проверку в браузере.',
                           15: 'Этот ролик требует входа или недоступен.'}.get(code, 'Ошибка гостевого каталога VK: ' + str(code)), code)
        return reply.get('response', {})

    def site(self, method, params=None):
        if not self.settings.get('token'):
            return self.guest(method, params)
        response = self.web.json('https://api.vkvideo.ru/method/' + method,
                                 dict(params or {}, access_token=self.settings['token'], v='5.251'))
        if response.get('error'):
            code = response['error'].get('error_code')
            raise VKError({5:'Сессия VK истекла. Войдите заново.', 7:'VK не предоставил доступ к этому разделу.',
                           15:'Этот раздел VK недоступен.', 6:'VK ограничил запросы. Подождите немного.'}
                          .get(code, 'Ошибка VK: ' + str(code)), code)
        return response.get('response', {})

    def profile(self):
        if not self.settings.get('token'):
            raise VKError('Войдите в VK', 5)
        users = self.site('users.get', {'fields':'photo_100,screen_name'})
        if not isinstance(users, list) or not users or not users[0].get('id'):
            raise VKError('VK не подтвердил аккаунт', 5)
        user = users[0]
        # Profile-only access is insufficient: validate the actual video API too.
        self.site('catalog.getVideo', {'url':'/subscriptions', 'need_blocks':0})
        return {'user_id':int(user['id']), 'name':' '.join([user.get('first_name',''),user.get('last_name','')]).strip()[:150],
                'photo':str(user.get('photo_100',''))[:2000], 'screen_name':str(user.get('screen_name',''))[:100]}

    def _page(self, result, which, query=None):
        rows = catalog.rows(result)
        if which == 'shows' and not rows and result.get('albums'):
            episodes = [str(album.get('first_video_id', '')) for album in result['albums'] if isinstance(album, dict)]
            episodes = [ref for ref in episodes if re.fullmatch(r'-?\d+_\d+', ref)][:60]
            if episodes:
                rows = catalog.rows(self.site('video.get', {'videos':','.join(episodes), 'extended':1}))
        return {'items':[tile for tile in (self.tile(item, include_live=which in ('tv','live')) for item in rows[:60]) if tile],
                'next':catalog.next_cursor(result, which, query)}

    def _broadcast_page(self, result):
        page = self._page(result, 'live')
        if not page['items'] or any(tile.get('was_live') for tile in page['items']):
            return page
        # VK's completed broadcasts live in the broadcaster's ordinary video library.
        # Prefer an active publisher known to retain replays, then try another in this feed.
        owners = list(dict.fromkeys(item['owner_id'] for item in page['items']))
        known = [-175168891, -228873962, -29484355]
        for owner in ([key for key in known if key in owners] + [key for key in owners if key not in known])[:2]:
            try:
                videos = self.site('video.get', {'owner_id':owner,'count':60,'extended':1})
            except VKError as error:
                if error.code in (7,15):
                    continue
                raise
            except (OSError, urllib.error.URLError):
                break
            seen = {tile['vk_id'] for tile in page['items']}
            archives = []
            for row in catalog.rows(videos):
                if row.get('live_status') != 'postlive' or not row.get('duration'):
                    continue
                tile = self.tile(row)
                if tile and tile['vk_id'] not in seen:
                    seen.add(tile['vk_id'])
                    archives.append(tile)
            if archives:
                active = page['items']
                page['items'] = [feed[i] for i in range(max(len(active),len(archives)))
                                 for feed in (active,archives) if i < len(feed)]
                break
        return page

    def _publisher_page(self, which, offset):
        feeds = []
        more = False
        for owner, name in PUBLISHERS[which]:
            result = self.site('video.get', {'owner_id':owner, 'offset':offset, 'count':20, 'extended':1})
            items = result.get('items', [])
            more = more or (len(items) == 20 and offset + 20 < int(result.get('count', 0)))
            tiles = [self.tile(dict(item, owner_name=name), include_live=which == 'tv') for item in items]
            feeds.append([tile for tile in tiles if tile])
        # Alternate publishers so both appear in the first screenful.
        items = [feed[i] for i in range(max(map(len, feeds))) for feed in feeds if i < len(feed)]
        return {'items':items, 'next':catalog.encode_cursor(dict(kind='publishers', which=which, offset=offset+20))
                if more else None}

    def _cursor_tag(self, value):
        key = str(self.settings.get('token') or 'vkride-guest').encode()
        return hmac.new(key, value.encode(), hashlib.sha256).hexdigest()[:24]

    def catalog_page(self, which, cursor=None, owner_id=None):
        if which not in CATEGORY_PATHS and which not in ('home', 'music_mix'):
            return self._catalog_page(which, cursor, owner_id)
        if cursor:
            if not isinstance(cursor, str) or len(cursor) > 16032:
                raise ValueError('Некорректная страница каталога')
            value, separator, tag = cursor.partition('.')
            if not separator or not hmac.compare_digest(self._cursor_tag(value), tag):
                raise ValueError('Страница относится к другой сессии')
            cursor = value
        result = self._music_mix(cursor) if which == 'music_mix' else self._catalog_page(which, cursor, owner_id)
        if result['next']:
            result['next'] += '.' + self._cursor_tag(result['next'])
        return result

    def _music_mix(self, cursor):
        params = {'count': 20}
        if cursor:
            page = catalog.decode_cursor(cursor, 'music_mix')
            params.update(payload=page['payload'], source_video=page['source_video'])
            if page.get('track_code'):
                params['track_code'] = page['track_code']
        result = self.site('video.getMusicMix', params)
        items = self._page(result, 'music_mix')['items']
        if not items and not cursor:
            raise VKError('VK не предоставил клипы музыкального микса')
        next_page = None
        payload = result.get('payload')
        if items and isinstance(payload, str) and 0 < len(payload) <= 2048:
            last = items[-1]['vk_id']
            raw = next((v for v in reversed(result.get('videos', [])) if isinstance(v, dict) and
                        str(v.get('owner_id')) + '_' + str(v.get('id')) == last), {})
            track = raw.get('track_code')
            next_page = catalog.encode_cursor({'kind': 'mix', 'which': 'music_mix', 'payload': payload,
                'source_video': last, 'track_code': track if isinstance(track, str) and len(track) <= 4096 else ''})
        return {'items': items, 'next': next_page}

    def _catalog_page(self, which, cursor=None, owner_id=None):
        paths = {'home':'/video', 'subscriptions':'/subscriptions', 'vk_history':'/history', 'watch_later':'/bookmarks'}
        paths.update(CATEGORY_PATHS)
        if which not in CATEGORY_PATHS and which not in ('home','channel') and not self.settings.get('token'):
            raise VKError('Войдите в VK, чтобы открыть этот раздел', 5)
        if which == 'mine':
            owner_id = self.settings.get('user_id')
        if which in ('channel','mine'):
            try:
                owner_id = int(owner_id)
            except (ValueError, TypeError):
                raise VKError('Канал не найден') from None
            if not owner_id or abs(owner_id) > 10**18:
                raise VKError('Канал не найден')
            page = catalog.decode_cursor(cursor, which, owner_id=owner_id)
            offset = page['offset'] if page else 0
            result = self.site('video.get', {'owner_id':owner_id,'count':40,'offset':offset,'extended':1})
            out = self._page(result, which)
            count = len(result.get('items', []))
            out['next'] = catalog.encode_cursor({'kind':'owner','which':which,'owner_id':owner_id,'offset':offset+count}) \
                if count and offset + count < int(result.get('count', 0)) else None
            return out
        if which not in paths:
            raise VKError('Неизвестный раздел VK')
        page = catalog.decode_cursor(cursor, which)
        if page:
            if page['kind'] == 'publishers':
                return self._publisher_page(which, page['offset'])
            result = self.site('catalog.getSection', {'section_id':page['section_id'],
                               'start_from':page['start_from'], 'count':40})
            return self._page(result, which)
        try:
            result = self.site('catalog.getVideo', {'url':paths[which], 'need_blocks':1, 'count':40})
        except VKError as error:
            if which not in PUBLISHERS or error.code not in (7, 15, 104):
                raise
            return self._publisher_page(which, 0)
        if which in CATEGORY_PATHS:
            section_path = urllib.parse.urlsplit(catalog.section(result).get('url', '')).path.rstrip('/')
            if section_path != paths[which] or not (catalog.rows(result) or (which == 'shows' and result.get('albums'))):
                if which in PUBLISHERS:
                    return self._publisher_page(which, 0)
                raise VKError('VK не предоставил видео выбранного раздела')
        return self._broadcast_page(result) if which == 'live' else self._page(result, which)

    def search_page(self, query, cursor=None):
        query = str(query).strip()[:200]
        if not query:
            raise VKError('Введите запрос')
        page = catalog.decode_cursor(cursor, 'search', query=query)
        result = self.site('catalog.getSection', {'section_id':page['section_id'],'start_from':page['start_from'],'count':40}) \
            if page else self.site('catalog.getVideoSearch', {'q':query,'query':query,'count':40,'need_blocks':1})
        return self._page(result, 'search', query)

    def home(self):
        result = self.site('catalog.getVideo', {'url': '/video', 'count': 40})
        groups = {str(-int(x['id'])): str(x.get('name', '')) for x in result.get('groups', []) if x.get('id')}
        out = []
        for item in result.get('videos', [])[:60]:
            item = dict(item, owner_name=groups.get(str(item.get('owner_id')), ''))
            tile = self.tile(item)
            if tile:
                out.append(tile)
        return out

    def api(self, method, params=None):
        token = self.settings.get('token')
        if not token:
            raise VKError('Для поиска и личных видео подключите VK на странице телефона. Публичную ссылку можно открыть без входа.')
        form = dict(params or {}, v=API_VERSION, access_token=token)
        result = self.web.json('https://api.vk.com/method/' + method, form)
        if 'error' in result:
            code = result['error'].get('error_code')
            messages = {5: 'Сессия VK истекла. Подключите аккаунт заново.',
                        6: 'VK ограничил частоту запросов. Подождите немного.',
                        7: 'У токена VK нет доступа к видео.',
                        9: 'VK временно ограничил запросы.',
                        14: 'VK просит пройти проверку в браузере.',
                        15: 'VK не разрешает доступ к этому видео.',
                        18: 'Аккаунт VK недоступен.',
                        100: 'VK не принял параметры запроса.'}
            raise VKError(messages.get(code, 'Ошибка VK API: ' + str(code)), code)
        return result.get('response')

    @staticmethod
    def tile(item, include_live=False):
        if not isinstance(item, dict):
            return None
        try:
            ref = reference(str(item['owner_id']) + '_' + str(item['id']))
        except (KeyError, ValueError):
            return None
        state = item.get('live_status')
        live = bool(state in ('started','waiting','upcoming','is_live','is_upcoming') or
                    (state not in ('finished','ended','was_live','postlive') and
                     (item.get('is_live') or item.get('live') or item.get('type') == 'live')))
        if state in ('finished','ended') and not item.get('duration'):
            return None
        if live and not include_live:
            return None
        images = [x for x in item.get('image', []) if isinstance(x, dict) and str(x.get('url', '')).startswith('https://')]
        images.sort(key=lambda x: abs(int(x.get('width', 0)) - 320))
        flags = {}
        if live:
            flags = {'is_live':True, 'playable':state not in ('waiting','upcoming','is_upcoming'), 'upcoming':state in ('waiting','upcoming','is_upcoming')}
        elif state in ('finished','ended','postlive','was_live') and item.get('duration'):
            flags['was_live'] = True
        return dict(ref, **flags, title=str(item.get('title') or 'VK Видео')[:300],
                    channel=str(item.get('owner_name') or item.get('author_name') or '')[:150],
                    duration_s=max(0, int(item.get('duration') or 0)),
                    thumbnail=images[0]['url'] if images else None,
                    meta=[str(item['views']) + ' просмотров'] if item.get('views') else [], owner_id=int(item['owner_id']), published=max(0, int(item.get('date') or 0)))

    def search(self, query, offset=0):
        query = str(query).strip()[:200]
        if not query:
            raise VKError('Введите запрос')
        # A complete VK link always means that one video, never a general web search.
        if re.match(r'^(?:https?://|(?:www\.)?vk(?:video)?\.(?:ru|com)/|-?\d+_\d+$)', query):
            return [self.video(query)]
        result = self.site('catalog.getVideoSearch', {'q': query, 'query': query, 'count': 40})
        items = [x.get('video', {}) for x in result.get('catalog_videos', []) if isinstance(x, dict)]
        return [tile for tile in (self.tile(x) for x in items[:60]) if tile]

    def mine(self, album_id=None):
        params = {'count': 50, 'extended': 1}
        if album_id is not None:
            params['album_id'] = int(album_id)
        result = self.api('video.get', params)
        return [tile for tile in (self.tile(x) for x in result.get('items', [])) if tile]

    def comments(self, vk_id, sort, offset, parent):
        owner, video = reference(vk_id)['vk_id'].split('_')
        if (sort not in ('asc', 'desc') or type(offset) is not int or not 0 <= offset <= 2147483647
                or type(parent) is not int or not 0 <= parent <= 2147483647):
            raise VKError('Некорректная страница комментариев')
        size = 10
        params = dict(owner_id=owner, video_id=video, sort=sort, offset=offset, count=size,
                      extended=1, need_likes=1)
        if parent:
            params['comment_id'] = parent
        try:
            result = self.api('video.getComments', params) if self.settings.get('token') else self.guest('video.getComments', params)
        except VKError as error:
            if not self.settings.get('token') and error.code in (5, 7, 15, 27, 28, 1051, 1117):
                raise VKError('Для просмотра комментариев войдите в VK.')
            raise
        if not isinstance(result, dict) or not isinstance(result.get('items'), list):
            raise VKError('VK вернул некорректную страницу комментариев')

        def number(value):
            return max(0, value) if type(value) is int else 0

        def words(value, limit):
            return re.sub(r'[\x00-\x08\x0b-\x1f\x7f]', '', value[:limit]).strip() if isinstance(value, str) else ''

        authors = {}
        for profile in (result.get('profiles') or [])[:200]:
            if isinstance(profile, dict) and number(profile.get('id')):
                authors[profile['id']] = ' '.join(filter(None, (words(profile.get('first_name'), 80),
                                                               words(profile.get('last_name'), 80))))
        for group in (result.get('groups') or [])[:200]:
            if isinstance(group, dict) and number(group.get('id')):
                authors[-group['id']] = words(group.get('name'), 160)
        raw = result['items'][:size]
        items = []
        for row in raw:
            if not isinstance(row, dict) or not number(row.get('id')):
                continue
            author_id = row.get('from_id')
            author = authors.get(author_id) if type(author_id) is int else None
            name = author or ('Сообщество' if type(author_id) is int and author_id < 0 else 'Пользователь VK')
            text = words(row.get('text'), 2400)
            text = re.sub(r'\[(?:id|club|public)[0-9]+\|([^\[\]\n]{1,160})\]', r'\1', text)
            deleted = bool(row.get('deleted'))
            likes, thread = row.get('likes'), row.get('thread')
            items.append(dict(id=row['id'], author='' if deleted else name, date=number(row.get('date')),
                              text='Комментарий удалён' if deleted else text or ('Вложение' if row.get('attachments') else 'Без текста'),
                              likes=number(likes.get('count')) if isinstance(likes, dict) and not deleted else 0,
                              replies=number(thread.get('count')) if isinstance(thread, dict) and not parent else 0))
        count = number(result.get('current_level_count', result.get('count')))
        following = offset + len(raw)
        return dict(items=items, count=count, next=following if len(raw) == size and following < count else None)

    def albums(self):
        result = self.api('video.getAlbums', {'count': 50, 'extended': 1, 'need_system': 1})
        return [{'id': str(x['id']), 'title': str(x.get('title') or 'Альбом')[:150],
                 'count': max(0, int(x.get('count') or 0))}
                for x in result.get('items', []) if isinstance(x, dict) and isinstance(x.get('id'), int)]

    def account(self):
        users = self.api('users.get')
        if not isinstance(users, list) or not users:
            raise VKError('VK не вернул данные аккаунта')
        u = users[0]
        # Verify that this grant can actually access the video API.
        self.api('video.get', {'count': 1})
        return {'user_id': int(u['id']), 'name': (str(u.get('first_name', '')) + ' ' + str(u.get('last_name', ''))).strip()[:150]}

    def video(self, url):
        ref = reference(url)
        try:
            call = self.site
            result = call('video.get', {'videos': ref['vk_id'], 'extended': 1})
            items = result.get('items', [])
            if items:
                tile = self.tile(items[0])
                if tile:
                    tile['url'] = ref['url']
                    return tile
        except VKError:
            pass
        # The link is saved even if the site's metadata is temporarily unavailable.
        # Playback will perform its own extraction and report an actionable error.
        try:
            info = self.extract(ref['url'])
            return dict(ref, title=str(info.get('title') or 'VK Видео')[:300],
                        channel=str(info.get('uploader') or '')[:150],
                        duration_s=max(0, int(info.get('duration') or 0)),
                        thumbnail=info.get('thumbnail'), meta=[])
        except Exception:
            return dict(ref, title='VK Видео · ' + ref['vk_id'], channel='', duration_s=0, thumbnail=None, meta=[])

    def extract(self, url):
        ref = reference(url)
        try:
            call = self.site
            response = call('video.get', {'videos': ref['vk_id']})
            item = next(iter(response.get('items') or []), None)
            if item:
                formats = []
                for name, stream in (item.get('files') or {}).items():
                    match = re.fullmatch(r'mp4_(\d+)', name)
                    if match and isinstance(stream, str) and stream.startswith('https://'):
                        formats.append({'format_id': name, 'height': int(match.group(1)), 'url': stream,
                                        'ext': 'mp4', 'protocol': 'https', 'vcodec': 'avc1', 'acodec': 'mp4a.40.2',
                                        'http_headers': {'User-Agent': UA, 'Referer': 'https://vkvideo.ru/'}})
                manifest = item.get('files', {}).get('dash_sep')
                if formats or (isinstance(manifest, str) and manifest.startswith('https://')):
                    tile = self.tile(item)
                    return dict(id=ref['vk_id'], title=tile['title'], uploader=tile['channel'],
                                thumbnail=tile['thumbnail'], duration=tile['duration_s'], formats=formats,
                                dash_manifest=manifest if isinstance(manifest, str) and manifest.startswith('https://') else None)
        except VKError:
            pass
        return self.extract_ytdlp(url)

    def extract_ytdlp(self, url):
        import socket
        from transport import ORIGINAL_CONNECT
        sys.path.insert(0, os.path.join(os.path.dirname(__file__), 'ytdlp.pyz'))
        import yt_dlp
        from yt_dlp.extractor.vk import VKIE
        from yt_dlp.utils import ExtractorError, urlencode_postdata

        class VKVideoIE(VKIE):
            # Current VK Video cookies belong to vkvideo.ru. Keeping the request
            # on that same official origin also avoids a needless vk.com hop.
            def _download_payload(self, path, video_id, data, fatal=True):
                data = dict(data, al=1)
                reply = self._download_json('https://vkvideo.ru/' + path + '.php', video_id,
                                            data=urlencode_postdata(data), fatal=fatal,
                                            headers={'X-Requested-With': 'XMLHttpRequest',
                                                     'Referer': url, 'Content-Type': 'application/x-www-form-urlencoded'})
                if reply is None:
                    return None
                code, payload = reply['payload']
                if str(code) == '3':
                    raise ExtractorError('Для этого ролика нужен вход в VK', expected=True)
                if str(code) != '0':
                    raise ExtractorError('VK не предоставил этот ролик: ' + str(code), expected=True)
                return payload

        class Quiet:
            def debug(self, message):
                pass
            warning = debug
            error = debug

        options = {'quiet': True, 'no_warnings': True, 'logger': Quiet(), 'skip_download': True,
                   'noplaylist': True, 'socket_timeout': 20, 'retries': 1, 'extractor_retries': 1,
                   'cachedir': False, 'http_headers': {'User-Agent': UA}, 'proxy': self.settings.get('proxy', '')}
        cookie_file = self.settings.get('cookie_file')
        if cookie_file:
            options['cookiefile'] = cookie_file
        previous_connect = socket.create_connection
        try:
            # yt-dlp implements its own SOCKS client; avoid tunnelling the proxy
            # connection through that same proxy a second time.
            socket.create_connection = ORIGINAL_CONNECT
            with yt_dlp.YoutubeDL(options) as ydl:
                ydl.add_info_extractor(VKVideoIE())
                result = ydl.extract_info(url, download=False)
                if result.get('is_live') or result.get('live_status') in ('is_live', 'is_upcoming'):
                    raise VKError('Прямые эфиры пока не поддерживаются')
                return result
        finally:
            socket.create_connection = previous_connect


def main():
    data = sys.stdin.buffer.read(MAX_INPUT + 1)
    if len(data) > MAX_INPUT:
        raise VKError('Request too large')
    request = json.loads(data)
    settings = request.get('settings') or {}
    if not isinstance(settings, dict):
        raise VKError('Invalid settings')
    provider = Provider(settings)
    method = request.get('method')
    if method == 'home':
        result = provider.catalog_page('home', request.get('cursor'))
    elif method == 'search':
        result = provider.search_page(request.get('q', ''), request.get('cursor'))
    elif method == 'catalog':
        result = provider.catalog_page(request.get('which'), request.get('cursor'), request.get('owner_id'))
    elif method == 'comments':
        result = provider.comments(request.get('vk_id'), request.get('sort'), request.get('offset'), request.get('parent'))
    elif method == 'profile':
        result = provider.profile()
    elif method == 'auth_start':
        result = vk_auth.begin(provider, request.get('device_name', 'VDrive MGU'))
    elif method == 'auth_poll':
        result = vk_auth.poll(provider.web, request.get('session'))
    elif method == 'auth_code':
        result = vk_auth.submit_code(provider.web, request.get('session'), request.get('code'))
    elif method == 'mine':
        result = provider.mine(request.get('album_id'))
    elif method == 'albums':
        result = provider.albums()
    elif method == 'account':
        result = provider.account()
    elif method == 'video':
        result = provider.video(request.get('url', ''))
    elif method == 'thumbnail':
        url = str(request.get('url', ''))
        host = urllib.parse.urlsplit(url).hostname or ''
        allowed = ('userapi.com', 'vkuserphoto.ru', 'vkvideo.ru', 'vk.com', 'vk.ru', 'vk.me', 'mycdn.me', 'okcdn.ru')
        if not any(host == name or host.endswith('.' + name) for name in allowed):
            raise VKError('Invalid thumbnail origin')
        body, headers = provider.web.read(url, limit=512 * 1024)
        if not body.startswith(b'\xff\xd8'):
            raise VKError('JPEG required')
        result = base64.b64encode(body).decode()
    elif method == 'extract':
        result = provider.extract(reference(request.get('url', ''))['url'])
    else:
        raise VKError('Unknown request')
    print(json.dumps({'ok': True, 'result': result}, ensure_ascii=False), flush=True)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        print(json.dumps({'ok': False, 'error': clean_error(exc), 'code':getattr(exc, 'code', None)}, ensure_ascii=False), flush=True)
        sys.exit(1)
