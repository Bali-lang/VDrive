# SPDX-License-Identifier: GPL-3.0-or-later
"""Bounded page cursors and catalogue rows; never put credentials in a cursor."""
import base64
import json
import re


def encode_cursor(data):
    return base64.urlsafe_b64encode(json.dumps(data, separators=(',', ':')).encode()).decode().rstrip('=')


def decode_cursor(value, which, query=None, owner_id=None):
    if not value:
        return None
    if not isinstance(value, str) or len(value) > 16000:
        raise ValueError('Некорректная страница каталога')
    try:
        data = json.loads(base64.urlsafe_b64decode(value + '=' * (-len(value) % 4)))
    except (ValueError, TypeError, UnicodeError):
        raise ValueError('Некорректная страница каталога') from None
    if not isinstance(data, dict) or data.get('which') != which or data.get('kind') not in ('section', 'owner', 'publishers', 'mix'):
        raise ValueError('Страница относится к другому разделу')
    if (data['kind'] == 'mix') != (which == 'music_mix'):
        raise ValueError('Некорректный тип страницы')
    if data['kind'] == 'mix':
        if not isinstance(data.get('payload'), str) or not 0 < len(data['payload']) <= 2048 or not re.fullmatch(
                r'-?\d{1,19}_\d{1,19}', str(data.get('source_video', ''))) or not isinstance(
                data.get('track_code'), str) or len(data['track_code']) > 4096:
            raise ValueError('Некорректная страница музыкального микса')
        return data
    if (data['kind'] == 'owner') != (which in ('channel', 'mine')) or (data['kind'] == 'publishers' and which not in ('tv', 'movies', 'kids')):
        raise ValueError('Некорректный тип страницы')
    if query is not None and data.get('query') != query:
        raise ValueError('Страница относится к другому запросу')
    if owner_id is not None and data.get('owner_id') != owner_id:
        raise ValueError('Страница относится к другому каналу')
    if data['kind'] == 'section':
        for key, limit in [('section_id', 2048), ('start_from', 8192)]:
            if not isinstance(data.get(key), str) or not 0 < len(data[key]) <= limit:
                raise ValueError('Некорректная страница каталога')
    elif not isinstance(data.get('offset'), int) or not 0 <= data['offset'] <= 100000:
        raise ValueError('Некорректная страница канала')
    return data


def section(response):
    if isinstance(response.get('section'), dict):
        return response['section']
    catalog = response.get('catalog', {})
    sections = catalog.get('sections', [])
    return next((s for s in sections if s.get('id') == catalog.get('default_section')),
                sections[0] if sections else {})


def rows(response):
    search = response.get('catalog_videos')
    videos = ([item.get('video', item) for item in search if isinstance(item, dict)]
              if isinstance(search, list) else response.get('videos', response.get('items', [])))
    videos = [dict(item) for item in videos if isinstance(item, dict)]
    groups = {str(-int(g['id'])): str(g.get('name', '')) for g in response.get('groups', []) if g.get('id')}
    people = {str(u['id']): ' '.join([u.get('first_name', ''), u.get('last_name', '')]).strip()
              for u in response.get('profiles', []) if u.get('id')}
    for item in videos:
        item['owner_name'] = item.get('owner_name') or groups.get(str(item.get('owner_id'))) or people.get(str(item.get('owner_id')), '')
    return videos


def next_cursor(response, which, query=None):
    current = section(response)
    start, identity = current.get('next_from'), current.get('id')
    if not isinstance(start, str) or not start or not isinstance(identity, str):
        return None
    data = dict(kind='section', which=which, section_id=identity, start_from=start)
    if query is not None:
        data['query'] = query
    return encode_cursor(data)
