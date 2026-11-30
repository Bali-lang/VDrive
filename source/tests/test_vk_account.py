import json
from pathlib import Path
import sys
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
import catalog
import vk_auth
from backend import Provider, VKError


class Web:
    def __init__(self, responses):
        self.responses = list(responses)
        self.calls = []

    def json(self, url, params):
        self.calls.append((url, params))
        return self.responses.pop(0)


class Auth(unittest.TestCase):
    session = {'token':'anonymous-test-token', 'hash':'test-auth-hash'}

    def test_qr_uses_fresh_site_session_and_official_vk_origin(self):
        provider = Provider(web=Web([{'response':{'auth_url':'https://qr.vk.ru/ca?q=test',
                                                   'auth_hash':'test-auth-hash','expires_in':180}}]))
        provider.guest_token = 'anonymous-test-token'
        result = vk_auth.begin(provider)
        self.assertEqual(result['session'], self.session)
        self.assertEqual(result['expires'], 180)
        self.assertNotIn('client_secret', provider.web.calls[0][1])

    def test_qr_cannot_point_at_a_foreign_login_page(self):
        provider = Provider(web=Web([{'response':{'auth_url':'https://evil.test/login','auth_hash':'test'}}]))
        provider.guest_token = 'anonymous-test-token'
        with self.assertRaises(vk_auth.AuthError):
            vk_auth.begin(provider)

    def test_pending_confirmation_code_expiration_and_user_grant(self):
        web = Web([{'response':{'status':state}} for state in [0,1,5,4,3]] +
                  [{'response':{'status':2,'access_token':'user-test-token','user_id':5}}])
        for expected in ['waiting','waiting','code_required','expired','cancelled']:
            self.assertEqual(vk_auth.poll(web, self.session)['state'], expected)
        result = vk_auth.poll(web, self.session)
        self.assertEqual(result['credential']['token'], 'user-test-token')
        self.assertEqual(result['state'], 'signed_in')

    def test_partial_token_and_invalid_codes_are_not_accepted(self):
        with self.assertRaises(vk_auth.AuthError):
            vk_auth.poll(Web([{'response':{'status':2,'access_token':'partial-test','is_partial':True}}]), self.session)
        web = Web([])
        with self.assertRaises(vk_auth.AuthError):
            vk_auth.submit_code(web, self.session, 'password')
        self.assertEqual(web.calls, [])

    def test_code_validation_uses_vk_auth_host_and_does_not_mistake_ack_for_login(self):
        web = Web([{'response':{'status':0}}, {'response':{'status':2}},
                   {'response':{'status':2,'access_token':'confirmed-test-token','user_id':5}}])
        self.assertEqual(vk_auth.submit_code(web, self.session, '123456')['state'], 'waiting')
        self.assertEqual(vk_auth.submit_code(web, self.session, '123456')['state'], 'waiting')
        grant = vk_auth.submit_code(web, self.session, '123456')
        self.assertEqual(grant['state'], 'signed_in')
        self.assertEqual(grant['credential']['token'], 'confirmed-test-token')
        for url, params in web.calls:
            self.assertEqual(url, 'https://api.vk.ru/method/auth.validateAuthCode')
            self.assertEqual(params['auth_hash'], self.session['hash'])
            self.assertEqual(params['access_token'], self.session['token'])
            self.assertEqual(params['validation_code'], '123456')

    def test_poll_uses_same_auth_origin_and_errors_are_classified(self):
        web = Web([{'response':{'status':0}}, {'error':{'error_code':3}},
                   {'error':{'error_code':1114}}])
        self.assertEqual(vk_auth.poll(web, self.session)['state'], 'waiting')
        self.assertEqual(web.calls[0][0], 'https://api.vk.ru/method/auth.checkAuthCode')
        with self.assertRaises(vk_auth.AuthError) as unknown:
            vk_auth.submit_code(web, self.session, '123456')
        self.assertEqual(unknown.exception.code, 3)
        self.assertIn('Обновите приложение', str(unknown.exception))
        with self.assertRaises(vk_auth.AuthError) as expired:
            vk_auth.poll(web, self.session)
        self.assertEqual(expired.exception.code, 1114)


class Catalog(unittest.TestCase):
    def test_paging_uses_returned_section_and_continuation(self):
        first = {'catalog':{'default_section':'section-one','sections':[{'id':'section-one','next_from':'page-two'}]},
                 'videos':[{'owner_id':-5,'id':1,'title':'First'}], 'groups':[{'id':5,'name':'Channel'}]}
        second = {'section':{'id':'section-one'}, 'videos':[{'owner_id':-5,'id':2,'title':'Second'}]}
        provider = Provider(web=Web([{'response':first},{'response':second}]))
        provider.guest_token = 'anonymous-test-token'
        page = provider.catalog_page('home')
        self.assertEqual(page['items'][0]['channel'], 'Channel')
        self.assertEqual(page['items'][0]['owner_id'], -5)
        next_page = provider.catalog_page('home', page['next'])
        self.assertEqual(next_page['items'][0]['vk_id'], '-5_2')
        self.assertEqual(provider.web.calls[1][1]['start_from'], 'page-two')
        self.assertTrue(provider.web.calls[1][0].endswith('/catalog.getSection'))
        self.assertIsNone(next_page['next'])

    def test_private_sections_require_account_and_use_vkvideo_api(self):
        guest = Provider(web=Web([]))
        with self.assertRaisesRegex(VKError, 'Войдите'):
            guest.catalog_page('subscriptions')
        web = Web([{'response':{'catalog':{},'videos':[{'owner_id':-7,'id':1,'title':'Subscribed video'}]}}])
        page = Provider({'token':'user-test-token','user_id':5},web).catalog_page('subscriptions')
        self.assertEqual(page['items'][0]['vk_id'], '-7_1')
        self.assertEqual(web.calls[0][0], 'https://api.vkvideo.ru/method/catalog.getVideo')
        self.assertEqual(web.calls[0][1]['url'], '/subscriptions')
        self.assertEqual(web.calls[0][1]['access_token'], 'user-test-token')

    def test_search_cursor_cannot_be_reused_for_a_different_query(self):
        cursor = catalog.encode_cursor({'kind':'section','which':'search','query':'BMW','section_id':'one','start_from':'two'})
        with self.assertRaises(ValueError):
            catalog.decode_cursor(cursor, 'search', query='Audi')

    def test_channel_pagination_binds_owner_and_offset(self):
        web = Web([{'response':{'count':41,'items':[{'owner_id':-5,'id':i+1,'title':'Video'} for i in range(40)]}},
                   {'response':{'count':41,'items':[{'owner_id':-5,'id':41,'title':'Last'}]}}])
        provider = Provider(web=web);provider.guest_token='anonymous-test-token'
        first=provider.catalog_page('channel', owner_id=-5)
        last=provider.catalog_page('channel', first['next'], -5)
        self.assertEqual(len(first['items']),40)
        self.assertEqual(last['items'][0]['vk_id'],'-5_41')
        self.assertEqual(web.calls[1][1]['offset'],40)
        with self.assertRaises(ValueError):
            provider.catalog_page('channel',first['next'],-7)


if __name__ == '__main__':
    unittest.main()
