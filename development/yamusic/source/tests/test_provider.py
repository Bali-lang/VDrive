import base64
import io
import hashlib
import hmac
import json
import tempfile
import sys
import unittest
import urllib.error
import urllib.parse
from unittest.mock import patch
from pathlib import Path
from types import SimpleNamespace
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from provider import Provider, MusicError, track, container, cover_url, SIGN_KEY, RESERVE
from backend import handle
from metadata_tags import read_tags


class Web:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    def read(self, url, data=None, headers=None, limit=None):
        self.calls.append((url, data, headers))
        value = self.replies.pop(0)
        if isinstance(value, Exception):
            raise value
        return json.dumps(value).encode(), {}


class Protocol(unittest.TestCase):
    def api(self, replies):
        web = Web(replies)
        return Provider({'access_token': 'fixture_private_token', 'uid': '99'}, web=web), web

    def test_personal_playlist_sources_and_account_ownership(self):
        for key, source in [('premiere', 'recentTracks'), ('daily', 'daily'), ('stash', 'missedLikes')]:
            raw = {'uid': 123, 'kind': 504, 'title': 'Личная подборка', 'trackCount': 40,
                   'ogImage': 'music-avatars.music.yandex.net/get-music/1/%%'}
            api, web = self.api([{'result': {'ready': True, 'data': raw}}])
            with patch('backend.Provider', return_value=api):
                result = handle({'method': 'browse', 'section': 'personal', 'id': key})
            item = result['items'][0]
            self.assertEqual(item['id'], '123:504')
            self.assertEqual(item['type'], 'playlist')
            self.assertEqual(item['personalKey'], key)
            self.assertTrue(item['cover'].endswith('/300x300'))
            self.assertFalse(result['more'])
            self.assertEqual(web.calls[0][0], 'https://api.music.yandex.net/playlists/personal/' + source)
            api, web = self.api([{'result': {'tracks': [{'id': '1', 'title': 'Track'}], 'title': 'Daily'}}])
            api.browse('playlist', cid=item['id'])
            self.assertEqual(web.calls[0][0], 'https://api.music.yandex.net/users/123/playlists/504')

    def test_personal_not_ready_missing_data_and_invalid_key(self):
        for raw in [{'ready': False, 'data': {'uid': 123, 'kind': 504}}, {},
                    {'ready': True, 'data': {'kind': 504}}, {'ready': True, 'data': {'uid': 123, 'kind': 504, 'available': False}}]:
            api, _ = self.api([{'result': raw}])
            self.assertEqual(api.browse('personal', cid='daily')['items'], [])
        api, web = self.api([])
        with self.assertRaises(MusicError):
            api.browse('personal', cid='../other')
        self.assertEqual(web.calls, [])
        self.assertEqual(api.browse('personal', page=1, cid='daily')['items'], [])
        self.assertEqual(web.calls, [])

    def test_track_wave_uses_selected_track_seed(self):
        api, web = self.api([{'result': {'radioSessionId': 's', 'sequence': [{'track': {'id': '2', 'title': 'Similar'}}]}}])
        api.wave(seed='track:42')
        self.assertEqual(json.loads(web.calls[0][1])['seeds'], ['track:42'])

    def test_cover_urls_and_album_fallback(self):
        cdn = 'avatars.mds.yandex.net/get-music/1/%%'
        expected = 'https://' + cdn.replace('%%', '300x300')
        self.assertEqual(cover_url('//' + cdn), expected)
        self.assertEqual(cover_url('https://avatars.mds.yandex.net:bad/path'), '')
        row = {'id': 42, 'coverUri': 'https://other.invalid/img', 'albums': [
            {'id': 1}, {'id': 2, 'coverUri': '//' + cdn}]}
        self.assertEqual(track(row)['cover'], expected)

    def test_artwork_metadata_reaches_wave_album_and_playlists(self):
        cdn = 'music-avatars.music.yandex.net/get-music-content/4467280/7dd2fe1e.a.14379204-1/'
        expected = 'https://' + cdn + '300x300'
        blocked = 'https://other.invalid/img'
        def picture(method, reply, **query):
            api, _ = self.api([{'result': reply}])
            with patch('backend.Provider', return_value=api):
                return handle(dict(query, method=method))['items'][0]['cover']
        row = {'id': '79247263', 'title': 'Не плачь', 'ogImage': cdn + '%%x%%'}
        self.assertEqual(picture('wave', {'sequence': [{'track': row}], 'radioSessionId': 's'}), expected)
        album = {'id': 14379204, 'coverUri': blocked, 'ogImage': cdn + '%%'}
        self.assertEqual(picture('browse', {'albums': {'results': [album]}},
                                 section='search', kind='album', q='album'), expected)
        playlist = {'kind': 3, 'cover': {'uri': blocked}, 'ogImage': cdn + '%%'}
        self.assertEqual(picture('browse', [playlist], section='playlists'), expected)
        self.assertEqual(track({'id': 1, 'albums': [album]})['cover'], expected)
        self.assertEqual(picture('browse', [{'kind': 3, 'cover': {'itemsUri': [blocked, cdn + '%%']}}],
                                 section='playlists'), expected)
        canonical = cdn + '100x100'
        self.assertEqual(track(dict(row, coverUri=canonical))['cover'], 'https://' + canonical)
        self.assertEqual(track(dict(row, ogImage=blocked))['cover'], '')
        for invalid in ('https://music-avatars.music.yandex.net.other.invalid/path',
                        'https://other.invalid@music-avatars.music.yandex.net/path',
                        'https://music-avatars.music.yandex.net:8080/path'):
            self.assertEqual(cover_url(invalid), '')
        self.assertEqual(cover_url(cdn + '?w=%%&h=%%&tag=1'), 'https://' + cdn + '?w=300&h=300&tag=1')

    def test_device_flow_and_pending(self):
        api, web = self.api([{'device_code': 'private_device', 'user_code': 'ABCD', 'verification_url': 'https://ya.ru/device', 'interval': 6, 'expires_in': 300}, {'error': 'authorization_pending'}])
        code = api.auth_start('fixture_device')
        self.assertEqual(code['interval'], 6)
        self.assertEqual(api.auth_poll(code['device_code']), {'state': 'waiting'})
        self.assertEqual(web.calls[0][0], 'https://oauth.yandex.ru/device/code')
        self.assertNotIn('fixture_private_token', str(web.calls))

    def test_foreign_login_url_rejected(self):
        api, _ = self.api([{'device_code': 'a', 'user_code': 'b', 'verification_url': 'https://evil.example/device'}])
        with self.assertRaises(MusicError):
            api.auth_start('fixture_device')

    def test_profile_plus_and_uid(self):
        api, _ = self.api([{'result': {'account': {'uid': 99, 'displayName': 'Тест'}, 'plus': {'hasPlus': True}}}])
        self.assertEqual(api.profile(), {'connected': True, 'uid': '99', 'name': 'Тест', 'plus': True})

    def test_liked_hydration_keeps_order(self):
        api, _ = self.api([{'result': {'library': {'tracks': [{'id': 5, 'albumId': 8}, {'id': 4}]}}}, {'result': [{'id': 4, 'title': 'Б'}, {'id': 5, 'title': 'А'}]}])
        result = api.browse('liked')
        self.assertEqual([i['id'] for i in result['items']], ['5', '4'])
        self.assertTrue(all(i['liked'] for i in result['items']))
        self.assertFalse(result['more'])

    def test_offline_snapshot_and_batched_catalog(self):
        rows = [{'id': str(i), 'albumId': 18} for i in range(61, 0, -1)]
        api, web = self.api([{'result': {'library': {'tracks': rows, 'uid': 99, 'trackCount': 61}}}])
        with patch('backend.Provider', return_value=api):
            result = handle({'method': 'liked_ids'})
            self.assertEqual(result, {'complete': True, 'ids': [r['id'] for r in rows]})
            for offset in range(0, len(rows), 30):
                ids = result['ids'][offset:offset + 30]
                web.replies.append({'result': [{'id': i, 'albums': [{'title': 'Альбом'}]} for i in reversed(ids)]})
                batch = handle({'method': 'tracks', 'ids': ids})['items']
                self.assertEqual([i['id'] for i in batch], ids)
                self.assertTrue(all(i['liked'] and i['albumTitle'] == 'Альбом' for i in batch))
            with self.assertRaises(MusicError):
                handle({'method': 'tracks', 'ids': result['ids']})
        self.assertEqual(sum(c[0].endswith('/users/99/likes/tracks') for c in web.calls), 1)
        self.assertEqual([c[0] for c in web.calls[1:]], ['https://api.music.yandex.net/tracks'] * 3)
        rows = [{'id': id_, 'timestamp': stamp} for id_, stamp in [
            (7, '2024-01-01T00:00:00Z'), (8, '2025-01-01T01:00:00+01:00'),
            (1, '2025-01-01T00:00:00Z'), (7, '2023-01-01T00:00:00Z')]]
        api, _ = self.api([{'result': {'library': {'tracks': rows}}}])
        self.assertEqual(api.liked_ids()['ids'], ['8', '1', '7'])

    def test_partial_likes_cannot_confirm_unlikes(self):
        for value in [None, {}, {'library': {}}, {'library': {'uid': 98, 'tracks': []}},
                      {'library': {'tracks': [None]}}, {'library': {'tracks': [{'id': '../x'}]}},
                      {'library': {'tracks': [], 'more': True}}, {'tracks': [], 'total': 30},
                      {'library': {'tracks': []}, 'pager': {'total': 30}},
                      {'library': {'tracks': [], 'complete': False}}]:
            api, _ = self.api([{'result': value}])
            with self.subTest(value=value), self.assertRaises(MusicError) as raised:
                api.liked_ids()
            self.assertEqual(raised.exception.code, 'INCOMPLETE')
        api, _ = self.api([{'result': {'library': {'tracks': []}}}])
        self.assertEqual(api.liked_ids(), {'ids': [], 'complete': True})

    def test_download_storage_budget_and_batch_tags(self):
        # Complete 128k 44.1kHz Layer III frames, no network/account.
        song = (bytes.fromhex('fffb9000') + bytes(413)) * 800
        with tempfile.TemporaryDirectory(prefix='yamusic-provider-budget-') as root:
            dest = Path(root) / 'audio.mp3'
            part = Path(str(dest) + '.part')
            observed = []
            self_test = self

            class Response(io.BytesIO):
                def read(self, n=-1):
                    self_test.assertLessEqual(n, 128 * 1024)
                    self_test.assertGreater(n, 0)
                    observed.append(part.stat().st_size if part.exists() else 0)
                    return super().read(n)

            def run(budget, length=None, free=2 * RESERVE, verified=None):
                api, _ = self.api([])
                response = Response(song)
                response.headers = {} if length is None else {'Content-Length': str(length)}
                api.web.open = lambda *args, **kwargs: response
                with patch.object(api, 'file_info', return_value={'url': 'https://cdn.invalid/full', 'codec': 'mp3'}), \
                        patch('provider.os.statvfs', return_value=SimpleNamespace(f_bavail=free // 4096, f_frsize=4096)), \
                        patch.object(api, 'request', side_effect=AssertionError('redundant /tracks')) as lookup:
                    value = api.download('42', str(dest), 'nq', budget, verified)
                    lookup.assert_not_called()
                    return value

            for length in (len(song), None):
                observed.clear()
                self.assertEqual(run(150000, length), {'requiredBytes': len(song)})
                self.assertLessEqual(max(observed or [0]), 150000)
                self.assertEqual(list(Path(root).iterdir()), [])
            for budget in (None, 10000000):
                with self.assertRaises(MusicError) as raised:
                    run(budget, len(song), RESERVE)
                self.assertEqual(raised.exception.code, 'STORAGE')
                self.assertFalse(dest.exists())
            with self.assertRaises(MusicError) as raised:
                run(-1)
            self.assertEqual(raised.exception.code, 'BAD_REQUEST')
            self.assertEqual(run(len(song))['source']['metadataStatus'], 'original')
            self.assertEqual(dest.read_bytes(), song)
            verified = {'id': '42', 'title': 'Песня', 'artist': 'Группа', 'albumTitle': 'Альбом'}
            info = run(10 * 1024 * 1024, len(song), verified=verified)
            self.assertEqual(info['source']['metadataStatus'], 'applied')
            with dest.open('rb') as inp:
                tags = read_tags(inp).values()
            self.assertEqual([tags[k] for k in ('TIT2', 'TPE1', 'TALB')], ['Песня', 'Группа', 'Альбом'])
            self.assertEqual(list(Path(root).iterdir()), [dest])

    def test_known_missing_plus_blocks_acquisition_before_network(self):
        api, web = self.api([])
        api.credentials['plus'] = False
        with self.assertRaises(MusicError) as raised:
            api.download('42', 'unused')
        self.assertEqual(raised.exception.code, 'PLUS_REQUIRED')
        self.assertEqual(web.calls, [])

    def test_search_and_container_mapping(self):
        api, web = self.api([{'result': {'albums': {'page': 0, 'perPage': 20, 'total': 25, 'results': [{'id': 9, 'title': 'Альбом', 'artists': [{'name': 'Тест'}]}]}}}])
        value = api.browse('search', query='тест', kind='album')
        self.assertTrue(value['more'])
        self.assertEqual(value['items'][0]['type'], 'album')
        self.assertIn('type=album', web.calls[0][0])
        self.assertEqual(container({'kind': 3, 'owner': {'uid': 99}, 'cover': {'itemsUri': []}}, 'playlist')['id'], '99:3')

    def test_optional_catalog_metadata_does_not_break_playable_tracks(self):
        for metadata in ({'artists': None, 'albums': None},
                         {'artists': [None, {'id': 8, 'name': 'Исполнитель'}],
                          'albums': [None, {'id': 9, 'title': 'Альбом'}]},
                         {'artists': 'invalid', 'albums': {'id': 9}}):
            for duration in (None, 'unknown', -1, True):
                with self.subTest(metadata=metadata, duration=duration):
                    item = track(dict(metadata, id=42, title='Песня', durationMs=duration))
                    self.assertEqual(item['id'], '42')
                    self.assertEqual(item['title'], 'Песня')
                    self.assertEqual(item['durationMs'], 0)
        item = track({'id': 42, 'artists': [None, {'id': 8, 'name': 'Исполнитель'}],
                      'albums': [None, {'id': 9, 'title': 'Альбом'}], 'durationMs': 12345})
        self.assertEqual((item['artist'], item['artistId'], item['albumTitle']),
                         ('Исполнитель', '8', 'Альбом'))
        self.assertEqual(item['durationMs'], 12345)
        self.assertEqual(track({'id': 42, 'title': 'Песня', 'track': {}})['id'], '42')
        for raw in (None, [], {'id': '../42'}, {'track': 'invalid'}, {'id': True}):
            self.assertIsNone(track(raw))

    def test_batch_catalog_keeps_order_with_optional_album_fields(self):
        api, web = self.api([{'result': [None,
            {'id': 4, 'title': 'Вторая', 'albums': None, 'artists': None},
            {'track': {'id': 5, 'title': 'Первая', 'albums': [None, {'title': 'Альбом'}]}}]}])
        items = api.tracks(['5', '4'], liked=True, album_titles=True)
        self.assertEqual([item['id'] for item in items], ['5', '4'])
        self.assertEqual([item['albumTitle'] for item in items], ['Альбом', ''])
        self.assertTrue(all(item['liked'] for item in items))
        self.assertEqual(len(web.calls), 1)

    def test_nullable_container_metadata_in_browse(self):
        api, _ = self.api([{'result': {'albums': {'results': [None, {},
            {'id': 9, 'title': 'Альбом', 'artists': None, 'trackCount': 'unknown'}]}}}])
        item = api.browse('search', query='альбом', kind='album')['items'][0]
        self.assertEqual((item['id'], item['artist'], item['count']), ('9', '', 0))
        self.assertEqual(container({'uid': 99, 'kind': 3, 'owner': 'invalid',
                                    'trackCount': None}, 'playlist')['id'], '99:3')
        # Invalid ownership still cannot turn into an arbitrary API path.
        for raw in ({'kind': 3}, {'uid': '../99', 'kind': 3}):
            with self.assertRaises(MusicError) as raised:
                container(raw, 'playlist')
            self.assertEqual(raised.exception.code, 'BAD_REQUEST')
        api, _ = self.api([{'result': {'volumes': [None, [{'id': 7, 'title': 'Песня'}]]}}])
        self.assertEqual([i['id'] for i in api.browse('album', cid='9')['items']], ['7'])

    def test_partial_browse_keeps_valid_rows_without_confirming_offline_unlikes(self):
        rows = [None, {}, {'id': '../bad'}, {'id': 4, 'albumId': 'invalid'}]
        reply = {'result': {'library': {'tracks': rows}}}
        api, web = self.api([reply, {'result': [{'id': 4, 'title': 'Песня'}]}])
        self.assertEqual([i['id'] for i in api.browse('liked')['items']], ['4'])
        self.assertEqual(urllib.parse.parse_qs(web.calls[1][1].decode())['track-ids'], ['4'])
        api, _ = self.api([reply])
        with self.assertRaises(MusicError) as raised:
            api.liked_ids()
        self.assertEqual(raised.exception.code, 'INCOMPLETE')
        for section in ('albums', 'playlists'):
            row = {'id': 9} if section == 'albums' else {'kind': 3}
            api, _ = self.api([{'result': [None, {}, row]}])
            self.assertEqual(len(api.browse(section)['items']), 1)

    def test_optional_pager_and_invalid_page(self):
        api, web = self.api([])
        with self.assertRaises(MusicError) as raised:
            api.browse('search', page='invalid', query='песня')
        self.assertEqual(raised.exception.code, 'BAD_REQUEST')
        self.assertEqual(web.calls, [])
        api, _ = self.api([{'result': {'albums': {'page': 'unknown', 'perPage': None,
                                               'total': 'unknown', 'results': [{'id': 9}]}}}])
        self.assertFalse(api.browse('search', kind='album', query='альбом')['more'])
        for page_value in (None, 'unknown', 2):
            api, _ = self.api([{'result': {'albums': {'page': page_value, 'perPage': 30,
                                                   'total': 70, 'results': []}}}])
            self.assertFalse(api.browse('search', page=2, kind='album', query='альбом')['more'])
        api, _ = self.api([{'result': {'pager': None, 'tracks': [{'id': 7, 'title': 'Песня'}]}}])
        self.assertEqual([i['id'] for i in api.browse('artist', cid='9')['items']], ['7'])

    def test_track_rows_hydrates_only_valid_missing_ids(self):
        api, web = self.api([{'result': [{'id': 6, 'title': 'Загруженная'}]}])
        items = api.track_rows([None, {'track': 'invalid'}, {'id': '../bad'},
                               {'track': {'id': 6}}, {'id': 7, 'title': 'Готовая', 'artists': None}])
        self.assertEqual([item['id'] for item in items if item], ['6', '7'])
        self.assertEqual(len(web.calls), 1)
        self.assertEqual(urllib.parse.parse_qs(web.calls[0][1].decode())['track-ids'], ['6'])

    def test_modern_mp3_stream_requires_non_preview_raw(self):
        api, web = self.api([{'result': {'downloadInfo': {'quality': 'nq', 'codec': 'mp3', 'transport': 'raw', 'url': 'https://cdn.example/song'}}}])
        self.assertEqual(api.file_info('123')['url'], 'https://cdn.example/song')
        self.assertIn('transports=raw', web.calls[0][0])
        self.assertIn('sign=', web.calls[0][0])
        self.assertEqual(web.calls[0][2]['Authorization'], 'OAuth fixture_private_token')
        for info in [{'quality': 'preview'}, {'quality': 'smart_preview'}, {'quality': 'nq', 'codec': 'mp3', 'transport': 'encraw'}]:
            api, _ = self.api([{'result': {'downloadInfo': info}}])
            with self.assertRaises(MusicError):
                api.file_info('123')

    def test_quality_is_signed_and_actual_fallback_is_reported(self):
        for quality in ('nq', 'lossless'):
            api, web = self.api([{'result': {'downloadInfo': {'quality': 'nq', 'codec': 'mp3', 'bitrate': 192, 'transport': 'raw', 'url': 'https://cdn.example/song'}}}])
            with patch('provider.time.time', return_value=1795500000):
                result = api.file_info('123', quality)
            query = urllib.parse.parse_qs(urllib.parse.urlsplit(web.calls[0][0]).query)
            codecs = 'flac,mp3' if quality == 'lossless' else 'mp3'
            expected = base64.b64encode(hmac.new(SIGN_KEY, ('1795500000123' + quality + codecs.replace(',', '') + 'raw').encode(), hashlib.sha256).digest()).decode().rstrip('=')
            self.assertEqual(query['quality'], [quality])
            self.assertEqual(query['codecs'], [codecs])
            self.assertEqual(query['sign'], [expected])
            self.assertEqual(result['bitrateKbps'], 192)
            self.assertEqual(result['fallback'], quality != 'nq')
            self.assertNotIn('lossless', result['codec'])

    def test_dislike_and_track_artist_wave(self):
        for seed in ('track:123', 'artist:77'):
            api, web = self.api([{'result': {'revision': 2}}, {'result': {'radioSessionId': 'session-1', 'sequence': [{'track': {'id': 3, 'title': 'Тест', 'artists': [{'id': 77, 'name': 'Артист'}]}}]}}])
            self.assertTrue(api.dislike('123', True)['on'])
            result = api.wave(seed=seed)
            self.assertEqual(result['items'][0]['artistId'], '77')
            self.assertIn('/users/99/dislikes/tracks/add-multiple', web.calls[0][0])
            self.assertEqual(json.loads(web.calls[1][1])['seeds'], [seed])
        api, _ = self.api([])
        with self.assertRaises(MusicError):
            api.wave(seed='arbitrary:1')

    def test_wave_session_and_feedback_wire_shape(self):
        api, web = self.api([{'result': {'radioSessionId': 'session-1', 'batchId': 'batch-1', 'sequence': [{'type': 'track', 'track': {'id': 3, 'title': 'Тест'}}]}}, {'result': 'ok'}])
        result = api.wave()
        self.assertEqual(result['session'], 'session-1')
        self.assertEqual(result['items'][0]['id'], '3')
        self.assertEqual(json.loads(web.calls[0][1])['seeds'], ['user:onyourwave'])
        api.feedback('session-1', 'skip', '3', 12300, 'batch-1')
        event = json.loads(web.calls[1][1])
        self.assertEqual(event['event']['type'], 'skip')
        self.assertEqual(event['event']['totalPlayedSeconds'], 12.3)

    def test_errors_and_paths(self):
        api, _ = self.api([urllib.error.HTTPError('https://api.music.yandex.net/account/status', 401, 'Unauthorized', {}, io.BytesIO(b'{}'))])
        with self.assertRaises(MusicError) as error:
            api.profile()
        self.assertEqual(error.exception.code, 'AUTH_INVALID')
        for value in ['../1', '1/../2', 'a', '-1']:
            with self.assertRaises(MusicError):
                api.file_info(value)
        self.assertFalse(cover_url('https://127.0.0.1/x'))
        self.assertTrue(cover_url('avatars.yandex.net/get-music/abc/%%').endswith('/300x300'))
        self.assertTrue(track({'id': 7, 'available': False, 'availableForPremiumUsers': True})['available'])


if __name__ == '__main__':
    unittest.main()
