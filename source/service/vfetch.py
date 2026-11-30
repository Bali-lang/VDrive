#!/usr/bin/env python3
"""VK extraction/download worker, speaking RideTube's player protocol."""
import argparse
import json
import http.client
import hashlib
import os
import uuid
import sys
import threading
import time
import xml.etree.ElementTree as ET

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from backend import Provider, clean_error
from library import KEY, atomic_json, load, reference
from transport import Web
from streaming import dash_streams, fetch_dash, prepare_audio

ROOT = '/var/opt/maga-vkvideo-d'
OUTPUT_LOCK = threading.Lock()


def emit(**data):
    with OUTPUT_LOCK:
        print(json.dumps(data, ensure_ascii=False), flush=True)


def select_streams(web, info, height, resolved=None, adaptive=False):
    manifests = []
    primary = info.get('dash_manifest')
    if isinstance(primary, str) and primary.startswith('https://'):
        manifests.append(primary)
    for fmt in info.get('formats') or []:
        if not isinstance(fmt, dict) or fmt.get('has_drm') or fmt.get('protocol') not in ('https', 'http_dash_segments', 'dash', None):
            continue
        url = fmt.get('manifest_url')
        if isinstance(url, str) and url.startswith('https://') and url not in manifests:
            manifests.append(url)
    error = None
    for url in manifests:
        try:
            streams = dash_streams(web, url, height, adaptive=adaptive)
            if resolved is not None:
                resolved.append(url)
            return streams
        except (OSError, http.client.HTTPException, ET.ParseError, ValueError) as exc:
            error = exc
    if error is not None:
        raise error
    raise ValueError('VK не предложил совместимый поток DASH H.264/AAC для этого ролика.')


def main(argv=None):
    os.umask(0o022)
    parser = argparse.ArgumentParser()
    parser.add_argument('command', choices=['fetch', 'extract', 'serve', 'prepare-audio'])
    parser.add_argument('--cache-dir', default=ROOT + '/cache/ytdlp')
    parser.add_argument('--height', type=int, choices=[360, 480, 720], default=720)
    parser.add_argument('--auto-quality', action='store_true')
    parser.add_argument('--window', action='store_true')
    parser.add_argument('--resume-ms', type=int, default=0)
    parser.add_argument('--prepared-audio')
    parser.add_argument('--lookup-stdin', action='store_true')
    parser.add_argument('--info')
    parser.add_argument('--pyz')
    parser.add_argument('--config', default=ROOT + '/conf/config.json')
    parser.add_argument('--library', default=ROOT + '/conf/library.json')
    parser.add_argument('id', nargs='?')
    parser.add_argument('output', nargs='?')
    a = parser.parse_intermixed_args(argv)
    if a.command == 'serve':
        emit(ev='warm')
        return main(json.loads(sys.stdin.readline()))
    if not a.id or not KEY.fullmatch(a.id) or not a.output:
        raise ValueError('Invalid player reference')
    settings = load(a.config, {})
    catalog = load(a.library, {})
    item = catalog.get(a.id)
    if not isinstance(item, dict):
        raise ValueError('Ссылка на ролик потеряна. Откройте её заново.')
    ref = reference(item.get('url'))
    # Invalidate across account, transport and canonical-reference changes even if
    # an old worker was already starting. The private pipe is never logged.
    context = hashlib.sha256(json.dumps([ref['url'], settings], sort_keys=True).encode()).hexdigest()
    info = streams = None
    web = Web(settings.get('proxy', ''))
    if a.command == 'fetch' and a.prepared_audio and a.lookup_stdin:
        try:
            hint = json.loads(sys.stdin.buffer.readline(32769))
            if hint.get('id') == a.id and hint.get('context') == context and 0 <= time.time()-hint['at'] <= 600:
                candidate = hint['info']
                streams = select_streams(web, candidate, a.height, adaptive=a.auto_quality)
                info = candidate
        except (OSError, ValueError, TypeError, KeyError, AttributeError, http.client.HTTPException, ET.ParseError):
            pass
    if info is None:
        info = Provider(settings).extract(ref['url'])
    info['id'] = a.id
    if a.command == 'extract':
        atomic_json(a.output, {'at': time.time(), 'id': a.id, 'info': info})
        emit(ev='extracted', id=a.id)
        return
    os.makedirs(a.output, mode=0o711, exist_ok=True)
    meta = {'id': a.id, 'title': info.get('title') or item.get('title') or 'VK Видео',
            'channel': info.get('uploader') or item.get('channel') or '',
            'duration_s': info.get('duration') or item.get('duration_s') or 0, 'chapters': []}
    resolved = []
    if streams is None:
        streams = select_streams(web, info, a.height, resolved, adaptive=a.auto_quality)
    if a.command == 'prepare-audio':
        if 0 < meta['duration_s'] <= 600 and prepare_audio(web, streams[1], a.output, a.id):
            emit(ev='prepared', lookup=dict(id=a.id, context=context, at=time.time(), info={
                'dash_manifest': resolved[0], 'title': meta['title'], 'uploader': meta['channel'], 'duration': meta['duration_s']}))
        return
    meta['controlMarker'] = 'VK-Ride-'+uuid.uuid4().hex
    meta['height'] = max(v['height'] for v in streams[0].get('variants', [streams[0]]))
    atomic_json(os.path.join(a.output, 'meta.json'), meta, 0o644)
    emit(ev='meta', title=meta['title'], duration_s=meta['duration_s'], chapters=[])
    return fetch_dash(web, streams, a.output, meta, emit, resume_ms=a.resume_ms, window=a.window, prepared=a.prepared_audio)


if __name__ == '__main__':
    try:
        main()
    except Exception as exc:
        emit(ev='error', msg=clean_error(exc))
        sys.exit(1)
