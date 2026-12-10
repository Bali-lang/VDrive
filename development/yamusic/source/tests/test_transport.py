"""Exercise the installed opener's redirects without network or credentials."""
import sys
import unittest
import urllib.request
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from transport import Web


class Redirects(unittest.TestCase):
    def setUp(self):
        with patch('transport.install_dns'), patch('transport.install_proxy'):
            self.web = Web()
        self.handler = next(h for h in self.web.opener.handlers
                            if isinstance(h, urllib.request.HTTPRedirectHandler))

    def redirect(self, url, target, headers=None, data=None):
        request = urllib.request.Request(url, data=data, headers=headers or {})
        return self.handler.redirect_request(request, None, 302, 'Found', {}, target)

    def test_https_cdn_redirect_keeps_unsigned_range_request(self):
        redirected = self.redirect('https://cdn.invalid/file?sign=fixture',
                                   'https://other.invalid/file?sign=fixture', {'Range': 'bytes=100-'})
        self.assertEqual(redirected.full_url, 'https://other.invalid/file?sign=fixture')
        self.assertEqual(redirected.get_header('Range'), 'bytes=100-')
        self.assertIsNone(redirected.get_header('Authorization'))

    def test_authenticated_redirect_stays_in_same_origin(self):
        headers = {'Authorization': 'OAuth fixture_never_real'}
        redirected = self.redirect('https://api.music.yandex.net/account/status',
                                   'https://API.music.yandex.net:443/account/status/', headers)
        self.assertEqual(redirected.get_header('Authorization'), headers['Authorization'])
        for target in ('https://other.invalid/status', 'https://api.music.yandex.net:444/status'):
            with self.subTest(target=target), self.assertRaises(ValueError):
                self.redirect('https://api.music.yandex.net/account/status', target, headers)

    def test_redirect_cannot_downgrade_or_embed_credentials(self):
        for target in ('http://api.music.yandex.net/path', 'ftp://other.invalid/path',
                       'https://user:pass@other.invalid/path'):
            with self.subTest(target=target), self.assertRaises(ValueError):
                self.redirect('https://api.music.yandex.net/path', target)
        with patch.object(self.web.opener, 'open') as opened:
            with self.assertRaises(ValueError):
                self.web.open('https://user:pass@other.invalid/path')
            opened.assert_not_called()

    def test_cross_origin_post_or_cookie_redirect_is_refused(self):
        for headers, data in (({}, b'code=fixture'), ({'Cookie': 'session=fixture'}, None)):
            with self.subTest(headers=headers), self.assertRaises(ValueError):
                self.redirect('https://oauth.yandex.ru/token', 'https://other.invalid/token', headers, data)


if __name__ == '__main__':
    unittest.main()
