import sys
import unittest
from pathlib import Path
from unittest.mock import Mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from backend import Provider, VKError


def video(owner, number=1, **fields):
    return dict(owner_id=owner, id=number, title='Передача', **fields)


def showcase(path, *videos):
    return {'catalog': {'default_section':'id', 'sections':[
        {'id':'id','url':'https://vkvideo.ru' + path,'next_from':'next'}]}, 'videos':videos}


class Categories(unittest.TestCase):
    def test_section_and_session_are_bound_before_network_request(self):
        provider = Provider()
        provider.site = Mock(return_value=showcase('/music', video(-1)))
        cursor = provider.catalog_page('music')['next']
        for section, token in [('shows', ''), ('music','different-account-session')]:
            provider.settings['token'] = token
            with self.assertRaises(ValueError):
                provider.catalog_page(section, cursor)
        self.assertEqual(provider.site.call_count, 1)
        provider.settings.clear()
        provider.catalog_page('music',cursor)
        self.assertEqual(provider.site.call_args.args[0], 'catalog.getSection')

    def test_root_fallback_never_uses_root_recommendations(self):
        provider = Provider()
        def site(method, params):
            if method == 'catalog.getVideo':
                return showcase('', video(-999))
            return {'count':50, 'items':[video(params['owner_id'], i+1+params['offset']) for i in range(20)]}
        provider.site = Mock(side_effect=site)
        result = provider.catalog_page('kids')
        self.assertEqual([x['channel'] for x in result['items'][:2]], ['Смешарики','Союзмультфильм'])
        self.assertNotIn(-999, [x['owner_id'] for x in result['items']])
        second = provider.catalog_page('kids', result['next'])
        self.assertTrue(set(x['vk_id'] for x in result['items']).isdisjoint(x['vk_id'] for x in second['items']))
        self.assertEqual(provider.site.call_args.args[1]['offset'],20)
        provider.site = Mock(side_effect=VKError('Ограничение',6))
        with self.assertRaises(VKError):
            provider.catalog_page('kids')

    def test_live_and_archived_broadcasts(self):
        provider = Provider()
        provider.site = Mock(return_value=showcase('/lives',
            video(-1,type='live',live_status='started'),
            video(-2,type='live',live_status='finished',duration=150)))
        active, archived = provider.catalog_page('live')['items']
        self.assertTrue(active['is_live'])
        self.assertTrue(active['playable'])
        self.assertFalse(archived.get('is_live', False))
        self.assertTrue(archived.get('playable',True))

    def test_live_page_interleaves_verified_archives_with_current_events(self):
        provider = Provider()
        provider.site = Mock(side_effect=[showcase('/lives',video(-2,type='live',live_status='waiting')),
            {'items':[video(-2,2,type='video',live_status='postlive',live=1,duration=200),
                      video(-2,3,type='video',duration=100),video(-2,4,type='live',live_status='finished')]}])
        items = provider.catalog_page('live')['items']
        self.assertEqual(len(items), 2)
        self.assertTrue(items[0]['upcoming'])
        self.assertTrue(items[1]['was_live'])
        self.assertEqual(items[1]['duration_s'],200)

    def test_shows_use_the_showcase_album_episode(self):
        provider = Provider()
        response = showcase('/tvshow')
        response['albums'] = [{'first_video_id':'-9_1'}, {'first_video_id':'invalid'}]
        provider.site = Mock(side_effect=[response, {'items':[video(-9)]}])
        self.assertEqual(provider.catalog_page('shows')['items'][0]['vk_id'],'-9_1')
        self.assertEqual(provider.site.call_args.args[1]['videos'],'-9_1')


if __name__ == '__main__':
    unittest.main()
