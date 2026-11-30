import io
import json
import os
from pathlib import Path
import re
import struct
import subprocess
import sys
import tempfile
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'service'))
from backend import Provider, VKError
from library import reference, player_key
from mp4 import demux, moov_box, track


class FakeWeb:
    def __init__(self, replies):
        self.replies = list(replies)
        self.calls = []

    def json(self, url, form):
        self.calls.append((url, form))
        return self.replies.pop(0)


class References(unittest.TestCase):
    def test_public_link_variants_keep_vk_id_and_list(self):
        expected = '-12345_456239001'
        for url in ['https://vkvideo.ru/video' + expected,
                    'https://vk.com/video' + expected,
                    'https://vk.ru/video' + expected,
                    'https://m.vk.com/feed?z=video' + expected + '%2Fclub12345',
                    'https://vkvideo.ru/video_ext.php?oid=-12345&id=456239001', expected]:
            self.assertEqual(reference(url)['vk_id'], expected)
        self.assertTrue(reference('https://vk.com/video' + expected + '?list=ln-access')['url'].endswith('?list=ln-access'))

    def test_foreign_origins_credentials_and_bad_ids_are_refused(self):
        for url in ['https://vkvideo.ru.evil.test/video-1_2', 'https://vkvideo.ru@127.0.0.1/video-1_2',
                    'file:///etc/passwd', 'https://vkvideo.ru:8443/video-1_2',
                    'https://vkvideo.ru/video0_1', '../12_34', 'https://youtube.com/watch?v=abc']:
            with self.assertRaises(ValueError, msg=url):
                reference(url)

    def test_player_keys_are_stable_and_match_daemon_protocol(self):
        key = player_key('-12345_456239001')
        self.assertRegex(key, r'^[A-Za-z0-9_-]{11}$')
        self.assertEqual(key, player_key('-12345_456239001'))
        self.assertNotEqual(key, player_key('-12345_456239002'))


class PublicProvider(unittest.TestCase):
    def test_dash_manifest_is_available_without_a_muxed_mp4_download(self):
        web = FakeWeb([{'response': {'items': [{'owner_id': -5, 'id': 123, 'title': 'Поток', 'duration': 90,
            'files': {'dash_sep': 'https://cdn.test/index.mpd'}}]}}])
        provider = Provider(web=web)
        provider.guest_token = 'test-only-anonymous-session'
        result = provider.extract('https://vkvideo.ru/video-5_123')
        self.assertEqual(result['dash_manifest'], 'https://cdn.test/index.mpd')
        self.assertEqual(result['formats'], [])

    def test_anonymous_search_unwraps_catalog_videos(self):
        web = FakeWeb([{'response': {'catalog_videos': [{'video': {'owner_id': -5, 'id': 123, 'title': 'BMW', 'duration': 30}}]}}])
        provider = Provider(web=web)
        provider.guest_token = 'test-only-anonymous-session'
        result = provider.search('BMW')
        self.assertEqual(result[0]['vk_id'], '-5_123')
        self.assertTrue(web.calls[0][0].endswith('/catalog.getVideoSearch'))
        self.assertEqual(web.calls[0][1]['q'], 'BMW')

    def test_guest_streams_use_real_native_mp4_fields(self):
        web = FakeWeb([{'response': {'items': [{'owner_id': -5, 'id': 123, 'title': 'Тест', 'duration': 30,
            'files': {'mp4_480': 'https://video.okcdn.ru/video.mp4', 'hls': 'https://video.okcdn.ru/video.m3u8'}}]}}])
        provider = Provider(web=web)
        provider.guest_token = 'test-only-anonymous-session'
        result = provider.extract('https://vkvideo.ru/video-5_123')
        self.assertEqual([f['format_id'] for f in result['formats']], ['mp4_480'])
        self.assertEqual(result['formats'][0]['acodec'], 'mp4a.40.2')

    def test_expired_guest_session_has_an_actionable_error(self):
        provider = Provider(web=FakeWeb([{'error': {'error_code': 5}}]))
        provider.guest_token = 'test-only-anonymous-session'
        with self.assertRaisesRegex(VKError, 'истекла'):
            provider.search('BMW')
        self.assertIsNone(provider.guest_token)

    def test_user_search_is_separate_from_anonymous_session(self):
        web = FakeWeb([{'response': {'catalog_videos': [{'video':{'owner_id': 5, 'id': 123, 'title': 'Моё видео'}}]}}])
        result = Provider({'token': 'test-only-user-session'}, web).search('BMW')
        self.assertEqual(result[0]['vk_id'], '5_123')
        self.assertEqual(web.calls[0][0], 'https://api.vkvideo.ru/method/catalog.getVideoSearch')
        self.assertEqual(web.calls[0][1]['access_token'], 'test-only-user-session')

    def test_unavailable_user_scope_is_not_reported_as_success(self):
        provider = Provider({'token': 'test-only-user-session'}, FakeWeb([{'response': [{'id': 5}]}, {'error': {'error_code': 7}}]))
        with self.assertRaisesRegex(VKError, 'доступа'):
            provider.account()


class Formats(unittest.TestCase):
    def test_backend_runs_in_isolated_python_without_system_site_packages(self):
        response = subprocess.run([sys.executable, '-I', str(ROOT / 'service/backend.py')],
                                  input='{"method":"unknown"}', capture_output=True, text=True, timeout=10)
        self.assertEqual(response.returncode, 1)
        self.assertIn('Unknown request', json.loads(response.stdout)['error'])

    def test_player_fetch_arguments_are_accepted_with_options_and_separator(self):
        response = subprocess.run([sys.executable, '-I', str(ROOT / 'service/vfetch.py'),
            '--config', '/dev/null', '--library', '/dev/null', 'fetch', '--cache-dir', '/tmp/vk-cli-test',
            '--height', '480', '--', 'wY4JROc2qjH', '/tmp/vk-cli-output'],
            capture_output=True, text=True, timeout=10)
        self.assertEqual(response.returncode, 1)
        self.assertIn('Ссылка на ролик потеряна', json.loads(response.stdout)['msg'])


@unittest.skipUnless(os.environ.get('FFMPEG'), 'Set FFMPEG to run the container integration test')
class ContainerIntegration(unittest.TestCase):
    def test_flat_mp4_with_b_frames_demuxes_to_playable_audio_and_h264(self):
        ffmpeg = os.environ['FFMPEG']
        with tempfile.TemporaryDirectory() as directory:
            source = str(Path(directory) / 'test.mp4')
            subprocess.run([ffmpeg, '-hide_banner', '-loglevel', 'error', '-f', 'lavfi', '-i',
                            'testsrc2=size=640x360:rate=25', '-f', 'lavfi', '-i',
                            'sine=frequency=1000:sample_rate=48000', '-t', '2', '-c:v', 'libx264',
                            '-bf', '2', '-c:a', 'aac', '-movflags', '+faststart', '-y', source], check=True, timeout=30)
            result = demux(source, directory, 'Тест', 'VK Ride')
            self.assertEqual(result['frames'], 50)
            self.assertEqual(result['duration_ms'], 2000)
            index = (Path(directory) / 'index.bin').read_bytes()
            self.assertEqual(index[:4], b'MGYI')
            self.assertEqual(struct.unpack_from('<I', index, 16)[0], 50)
            self.assertEqual(len(index), 32 + 17 * 50)
            for name in ['audio.m4a', 'video.h264']:
                subprocess.run([ffmpeg, '-hide_banner', '-loglevel', 'error', '-i',
                                str(Path(directory) / name), '-f', 'null', '-'], check=True, timeout=20)
            # A manipulated chunk offset cannot read beyond the source.
            data = bytearray(Path(source).read_bytes())
            at = data.index(b'stco')
            struct.pack_into('>I', data, at + 12, len(data) + 100)
            bad = Path(directory) / 'bad.mp4'; bad.write_bytes(data)
            with self.assertRaisesRegex(ValueError, 'outside file'):
                demux(str(bad), directory)


if __name__ == '__main__':
    unittest.main()
