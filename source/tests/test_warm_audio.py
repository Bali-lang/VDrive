import hashlib
import io
import json
from unittest.mock import patch

import contextlib
import os
from pathlib import Path
import tempfile
import unittest

from stream_fixture import Fixture, prepare
from streaming import dash_streams, fetch_dash, prepare_audio


class WarmAudio(unittest.TestCase):
    def test_committed_audio_is_retagged_without_opening_a_prefix(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            prepare(root / 'media', os.environ.get('FFMPEG', 'ffmpeg'))
            server = Fixture(root / 'media')
            server.gate.set()
            self.addCleanup(server.close)
            streams = dash_streams(server.web, 'https://cdn.invalid/index.mpd', 480)
            warm = root / 'warm'
            warm.mkdir()
            self.assertTrue(prepare_audio(server.web, streams[1], warm, 'track'))
            raw = warm / 'audio.raw'
            digest = hashlib.sha256(raw.read_bytes()).hexdigest()
            produced = []
            for name, item_id in [('hit', 'track'), ('miss', 'other')]:
                output = root / name
                output.mkdir()
                # Killed prior worker left a hardlink at its download path.
                os.link(raw, output / 'audio.src.m4a.part')
                events = []
                fetch_dash(server.web, streams, output, {'id': item_id, 'duration_s': 90,
                           'title': 'Actual clip', 'controlMarker': 'VK-Ride-actual'},
                           lambda **e: events.append(e['ev']), window=True, prepared=warm)
                self.assertIn('audio_ready', events)
                self.assertEqual('audio_head' in events, name == 'miss')
                self.assertEqual('audio' in events, name == 'miss')
                self.assertEqual(hashlib.sha256(raw.read_bytes()).hexdigest(), digest)
                produced.append((output / 'audio.m4a').read_bytes())
            self.assertEqual(produced[0], produced[1])
            self.assertIn(b'VK-Ride-actual', produced[0])

    def test_next_worker_revalidates_manifest_without_repeating_vk_lookup(self):
        import vfetch
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            prepare(root / 'media', os.environ.get('FFMPEG', 'ffmpeg'))
            server = Fixture(root / 'media')
            server.gate.set()
            self.addCleanup(server.close)
            item = '1234567890A'
            library, config, slot = root / 'library.json', root / 'config.json', root / 'slot'
            library.write_text(json.dumps({item: {'url': 'https://vkvideo.ru/video-1_5', 'duration_s': 90}}))
            config.write_text('{}')
            args = ['--config', str(config), '--library', str(library)]
            with patch.object(vfetch, 'Provider') as provider, patch.object(vfetch, 'Web', return_value=server.web):
                provider.return_value.extract.return_value = {'dash_manifest': 'https://cdn.invalid/index.mpd', 'duration': 90}
                recording = io.StringIO()
                with contextlib.redirect_stdout(recording):
                    vfetch.main(['prepare-audio'] + args + ['--', item, str(slot)])
                hint = json.loads(recording.getvalue())['lookup']
                for name in ['warm', 'changed-network', 'expired-url']:
                    if name == 'changed-network':
                        config.write_text('{"proxy":"different"}')
                    if name == 'expired-url':
                        config.write_text('{}')
                        hint['info']['dash_manifest'] = 'https://cdn.invalid/missing.mpd'
                    pipe = io.TextIOWrapper(io.BytesIO(json.dumps(hint).encode()))
                    with patch.object(vfetch.sys, 'stdin', pipe), contextlib.redirect_stdout(io.StringIO()):
                        vfetch.main(['fetch', '--window', '--prepared-audio', str(slot), '--lookup-stdin'] +
                                    args + ['--', item, str(root / name)])
                    self.assertTrue((root / name / 'audio.m4a').is_file())
                    self.assertEqual(provider.return_value.extract.call_count,
                                     {'warm': 1, 'changed-network': 2, 'expired-url': 3}[name])


if __name__ == '__main__':
    unittest.main()
