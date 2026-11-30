"""Local VK references: opaque player ids, bounded history and favourites."""
import base64
import hashlib
import json
import os
import re
import urllib.parse

VIDEO = re.compile(r'^(-?[1-9]\d{0,18})_([1-9]\d{0,18})$')
KEY = re.compile(r'^[A-Za-z0-9_-]{11}$')
HOSTS = {'vkvideo.ru', 'www.vkvideo.ru', 'vk.com', 'www.vk.com', 'm.vk.com',
         'vk.ru', 'www.vk.ru', 'm.vk.ru'}


def reference(text):
    text = str(text or '').strip()
    if VIDEO.fullmatch(text):
        return {'vk_id': text, 'url': 'https://vkvideo.ru/video' + text}
    if not text or len(text) > 2048:
        raise ValueError('Нужна ссылка на ролик VK Видео')
    if text.startswith(('vkvideo.ru/', 'vk.com/', 'vk.ru/')):
        text = 'https://' + text
    u = urllib.parse.urlsplit(text)
    if (u.scheme not in ('http', 'https') or u.hostname not in HOSTS
            or u.username or u.password or u.port not in (None, 80, 443)):
        raise ValueError('Поддерживаются ссылки vkvideo.ru, vk.com и vk.ru')
    query = urllib.parse.parse_qs(u.query)
    path = urllib.parse.unquote(u.path)
    candidate = re.fullmatch(r'/(?:video|clip)(-?\d+_\d+)/?', path)
    list_id = query.get('list', [''])[0]
    if not candidate:
        z = query.get('z', [''])[0].split('/')[0]
        candidate = re.fullmatch(r'(?:video|clip)(-?\d+_\d+)', z)
    if not candidate and path == '/video_ext.php':
        vid = query.get('oid', [''])[0] + '_' + query.get('id', [''])[0]
    else:
        vid = candidate.group(1) if candidate else ''
    if not VIDEO.fullmatch(vid):
        raise ValueError('В ссылке нет идентификатора ролика VK')
    if list_id and not re.fullmatch(r'[A-Za-z0-9_-]{1,100}', list_id):
        raise ValueError('Некорректная ссылка VK')
    return {'vk_id': vid, 'url': 'https://vkvideo.ru/video' + vid
            + ('?list=' + urllib.parse.quote(list_id) if list_id else '')}


def player_key(vk_id):
    if not VIDEO.fullmatch(vk_id):
        raise ValueError('Invalid VK video id')
    return base64.urlsafe_b64encode(hashlib.sha256(('vk:' + vk_id).encode()).digest()).decode()[:11]


def atomic_json(path, data, mode=0o600):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    temp = path + '.tmp.' + str(os.getpid())
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, mode)
    try:
        with os.fdopen(fd, 'w') as f:
            json.dump(data, f, ensure_ascii=False)
            f.flush()
            os.fsync(f.fileno())
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def load(path, default):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default
