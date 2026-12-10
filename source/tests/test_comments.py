"""VK comment response normalization and its read-only request contract."""
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from backend import Provider, VKError


class Web:
    def __init__(self, response):
        self.response = response
        self.calls = []

    def json(self, url, form):
        self.calls.append((url, form))
        return self.response


class Comments(unittest.TestCase):
    def test_authors_threads_and_top_level_offset(self):
        rows = [dict(id=i, from_id=2, date=10, text='[id2|Автор]\nТекст',
                     thread={'count': 8}, likes={'count': 12}) for i in range(1, 11)]
        rows[1].update(from_id=-4, text='', attachments=[{'type': 'photo'}])
        rows[2].update(deleted=True, text='Удалённый текст')
        web = Web({'response': dict(items=rows, count=240, current_level_count=15,
                                    profiles=[{'id': 2, 'first_name': 'Имя', 'last_name': 'Фамилия'}],
                                    groups=[{'id': 4, 'name': 'Канал'}])})
        p = Provider({'token':'test-only'}, web)
        page = p.comments('-456_789', 'desc', 0, 0)
        url, form = web.calls[0]
        self.assertTrue(url.endswith('/video.getComments'))
        self.assertEqual((form['owner_id'], form['video_id'], form['need_likes'], form['extended']), ('-456', '789', 1, 1))
        self.assertNotIn('comment_id', form)
        self.assertEqual((page['count'], page['next']), (15, 10))
        self.assertEqual(page['items'][0], dict(id=1,author='Имя Фамилия',date=10,text='Автор\nТекст',likes=12,replies=8))
        self.assertEqual((page['items'][1]['author'], page['items'][1]['text']), ('Канал','Вложение'))
        self.assertEqual(page['items'][2]['text'], 'Комментарий удалён')
        web.response['response'].update(items=rows[:1], current_level_count=11)
        page = p.comments('-456_789','asc',10,37)
        self.assertEqual(web.calls[-1][1]['comment_id'],37)
        self.assertEqual(web.calls[-1][1]['offset'],10)
        self.assertEqual(web.calls[-1][1]['sort'],'asc')
        self.assertIsNone(page['next'])
        self.assertEqual(page['items'][0]['replies'],0)

    def test_guest_read_failure_and_input_bounds(self):
        web = Web({'error': {'error_code': 15}})
        p = Provider(web=web)
        p.guest_token = 'guest-test-only'
        with self.assertRaisesRegex(VKError, 'войдите в VK'):
            p.comments('4_2','asc',0,0)
        self.assertEqual(len(web.calls),1)
        for args in [('POPULAR',0,0), ('asc',True,0), ('asc',-1,0), ('asc',0,-2)]:
            with self.assertRaises(VKError):
                p.comments('4_2',*args)
        self.assertEqual(len(web.calls),1)
        web.response = {'response': {'count': 0, 'items': []}}
        self.assertEqual(p.comments('4_2','asc',0,0),dict(count=0, items=[], next=None))
        web.response = {'response': {'items': None}}
        with self.assertRaisesRegex(VKError,'некорректную'):
            p.comments('4_2','asc',0,0)


if __name__ == '__main__':
    unittest.main()
