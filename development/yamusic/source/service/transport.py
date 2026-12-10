"""HTTPS with the car's CA bundle and optional SOCKS5 remote DNS."""
import http.cookiejar
import ipaddress
import json
import os
import socket
import ssl
import struct
import urllib.parse
import urllib.request
from uplink_dns import LEASE, install_dns

CA = '/var/opt/mgu-python/current/ssl/cacert.pem'
UA = ('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 '
      '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')
ORIGINAL_CONNECT = socket.create_connection


def https_origin(url):
    parts = urllib.parse.urlsplit(url)
    if parts.scheme != 'https' or not parts.hostname or parts.username or parts.password:
        raise ValueError('HTTPS required')
    return parts.hostname.lower(), parts.port or 443


class HTTPSRedirectHandler(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        old_origin, new_origin = https_origin(req.full_url), https_origin(newurl)
        if old_origin != new_origin and (req.data is not None or any(
                name.lower() in ('authorization', 'cookie', 'proxy-authorization')
                for name, _ in req.header_items())):
            raise ValueError('Cross-origin authenticated redirect refused')
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def exact(sock, count):
    data = bytearray()
    while len(data) < count:
        part = sock.recv(count - len(data))
        if not part:
            raise OSError('SOCKS5: connection closed')
        data.extend(part)
    return bytes(data)


def install_proxy(proxy):
    """No direct fallback. Only a local, unauthenticated SOCKS5 endpoint."""
    socket.create_connection = ORIGINAL_CONNECT
    if not proxy:
        return
    u = urllib.parse.urlsplit(proxy)
    if (u.scheme != 'socks5h' or u.hostname not in ('127.0.0.1', '127.0.0.2', '::1')
            or not u.port or u.username or u.password or u.path or u.query or u.fragment):
        raise ValueError('Invalid local SOCKS5 endpoint')

    def connect(address, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, source_address=None, **kwargs):
        host, port = address
        s = ORIGINAL_CONNECT((u.hostname, u.port), timeout, source_address)
        try:
            s.sendall(b'\x05\x01\x00')
            if exact(s, 2) != b'\x05\x00':
                raise OSError('SOCKS5: authentication refused')
            try:
                ip = ipaddress.ip_address(host)
                target = (b'\x01' if ip.version == 4 else b'\x04') + ip.packed
            except ValueError:
                name = host.encode('idna')
                if not 0 < len(name) < 256:
                    raise ValueError('Invalid host')
                target = b'\x03' + bytes([len(name)]) + name
            s.sendall(b'\x05\x01\x00' + target + struct.pack('>H', port))
            head = exact(s, 4)
            if head[:3] != b'\x05\x00\x00':
                raise OSError('SOCKS5: connection refused')
            length = {1: 4, 4: 16}.get(head[3])
            if head[3] == 3:
                length = exact(s, 1)[0]
            if length is None:
                raise OSError('SOCKS5: invalid reply')
            exact(s, length + 2)
            return s
        except BaseException:
            s.close()
            raise
    socket.create_connection = connect


class Web:
    def __init__(self, proxy='', cookies=None, lease_file=LEASE):
        install_proxy(proxy)
        install_dns(lease_file, enabled=not proxy)
        self.context = ssl.create_default_context(cafile=CA if os.path.isfile(CA) else None)
        self.jar = cookies or http.cookiejar.CookieJar()
        # Environment proxies must not silently override the selected route.
        self.opener = urllib.request.build_opener(
            urllib.request.ProxyHandler({}),
            HTTPSRedirectHandler(),
            urllib.request.HTTPCookieProcessor(self.jar),
            urllib.request.HTTPSHandler(context=self.context))
        self.opener.addheaders = [('User-Agent', UA), ('Accept-Language', 'ru-RU,ru;q=0.9')]

    def open(self, url, data=None, headers=None, timeout=25):
        https_origin(url)
        return self.opener.open(urllib.request.Request(url, data=data, headers=headers or {}), timeout=timeout)

    def read(self, url, data=None, headers=None, limit=4 * 1024 * 1024, timeout=25):
        with self.open(url, data, headers, timeout=timeout) as r:
            body = r.read(limit + 1)
            if len(body) > limit:
                raise ValueError('Response too large')
            return body, r.headers

    def json(self, url, form=None):
        body, headers = self.read(url, urllib.parse.urlencode(form).encode() if form is not None else None)
        charset = headers.get_content_charset() or 'utf-8'
        return json.loads(body.decode(charset).removeprefix('<!--'))
