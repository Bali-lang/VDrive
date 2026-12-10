"""Verified Yandex metadata for BMW's native MediaPlayer, without audio remux."""
import os
from metadata_tags import MetadataError, image_info, write_mp3


def fetch_cover(web, url, normalize_url):
    url = normalize_url(url)
    if not url:
        return None, None
    # Deliberately no OAuth header on the image CDN. Use the selected transport.
    with web.open(url, headers={'Accept': 'image/jpeg'}, timeout=6) as response:
        if normalize_url(response.geturl()) != response.geturl():
            raise MetadataError('Cover redirected outside the Yandex CDN')
        length = int(response.headers.get('Content-Length') or 0)
        if length > 1024 * 1024:
            raise MetadataError('Cover exceeds 1 MiB')
        picture = response.read(1024 * 1024 + 1)
        info = image_info(picture, response.headers.get('Content-Type'))
        return picture, info['mime']


def _objects(raw, field):
    rows = raw.get(field)
    return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []


def prepare(api, tid, normalize_cover, with_cover=True):
    """Fetch verified text/artwork independently of the audio transfer."""
    raw, picture, mime = None, None, None
    try:
        rows = api.request('/tracks', form={'track-ids': str(tid)}, timeout=6) or []
        raw = next((r for r in rows if isinstance(r, dict) and str(r.get('id')) == str(tid)), None)
    except Exception:
        pass
    if raw:
        albums = _objects(raw, 'albums')
        image = raw.get('coverUri') or next((a['coverUri'] for a in albums if a.get('coverUri')), '')
        if with_cover:
            try:
                picture, mime = fetch_cover(api.web, image, normalize_cover)
            except Exception:
                pass
        metadata = dict(title=str(raw.get('title') or '')[:512] or None,
                        artist=', '.join(str(a['name']) for a in _objects(raw, 'artists') if a.get('name'))[:512] or None,
                        album=(str(albums[0].get('title') or '')[:512] if albums else '') or None,
                        cover=picture, cover_mime=mime, replace_tags=True)
    else:
        metadata = {}
    return metadata


def enrich(api, part, destination, tid, duration_ms, normalize_cover, prepared=None):
    """Rebuild tags only from verified API data; never delay valid audio for art."""
    metadata = prepare(api, tid, normalize_cover) if prepared is None else prepared
    try:
        result = write_mp3(part, destination, duration_ms=duration_ms, **metadata)
        return dict(bytes=result['bytes'], tagsApplied=bool(metadata.get('replace_tags')), coverEmbedded=bool(metadata.get('cover')),
                    metadataStatus='applied' if metadata.get('replace_tags') else 'original')
    except (MetadataError, OSError, ValueError):
        # Original audio has already passed the frame index. Retain it intact.
        os.replace(part, destination)
        return dict(bytes=os.path.getsize(destination), tagsApplied=False,
                    coverEmbedded=False, metadataStatus='unavailable')
