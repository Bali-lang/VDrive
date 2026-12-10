"""Bounded single-request worker; JSON arrives through stdin, never argv."""
import json
import sys
from pathlib import Path
sys.path.insert(0, str(Path(__file__).resolve().parent))
from provider import Provider, MusicError, PAGE
from mp3 import prepare, MP3Error


def handle(request):
    api = Provider(request.get('credentials'), request.get('settings'))
    method = request.get('method')
    if method == 'auth_start':
        return api.auth_start(str(request.get('device') or ''))
    if method == 'auth_poll':
        return api.auth_poll(str(request.get('device_code') or ''))
    if method == 'auth_refresh':
        return api.auth_refresh()
    if method == 'profile':
        return api.profile()
    if method == 'browse':
        return api.browse(request.get('section'), request.get('page', 0), request.get('id', ''), request.get('q', ''), request.get('kind', 'track'))
    if method == 'liked_ids':
        return api.liked_ids()
    if method == 'tracks':
        api.uid()
        ids = request.get('ids')
        if not isinstance(ids, list) or len(ids) > PAGE:
            raise MusicError('Некорректный список треков.', 'BAD_REQUEST')
        return {'items': api.tracks(ids, liked=True, album_titles=True)}
    if method == 'like':
        return api.like(request.get('id'), request.get('on') is True)
    if method == 'dislike':
        return api.dislike(request.get('id'), request.get('on') is True)
    if method == 'wave':
        return api.wave(request.get('session', ''), request.get('queue'), request.get('seed', ''))
    if method == 'feedback':
        return api.feedback(request.get('session'), request.get('event'), request.get('id', ''), request.get('elapsed', 0), request.get('batch'))
    if method == 'download':
        return api.download(request.get('id'), request['path'], request.get('quality', 'nq'),
                            request.get('budgetBytes'), request.get('verifiedTrack'))
    if method == 'stream':
        from progressive import stream
        return stream(api, request.get('id'), request['path'], request.get('quality', 'nq'), request.get('verifiedTrack'))
    if method == 'segment':
        try:
            return prepare(request['source'], request['path'], request.get('ms', 0))
        except MP3Error as error:
            raise MusicError(str(error), 'MEDIA') from None
    if method == 'flac_prepare':
        from flac_file import prepare as prepare_lossless
        from flac import FLACError
        try:
            return prepare_lossless(request['source'], request['path'], request.get('ms', 0))
        except (FLACError, OSError) as error:
            raise MusicError(str(error), 'NATIVE_LOSSLESS') from None
    if method == 'thumbnail':
        return api.thumbnail(request.get('url'))
    raise MusicError('Неизвестная команда.', 'BAD_REQUEST')


if __name__ == '__main__':
    try:
        line = sys.stdin.buffer.read(1024 * 1024 + 1)
        if len(line) > 1024 * 1024:
            raise MusicError('Слишком большой запрос.', 'BAD_REQUEST')
        result = {'ok': True, 'result': handle(json.loads(line))}
    except MusicError as error:
        result = {'ok': False, 'error': str(error), 'code': error.code}
    except Exception:
        result = {'ok': False, 'error': 'Не удалось связаться с Яндексом. Проверьте сеть и повторите.', 'code': 'NETWORK'}
    print(json.dumps(result, ensure_ascii=False, separators=(',', ':')))
