import socket
import json
import struct
import sys
import tempfile
import threading
import unittest
from unittest import mock
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'service'))
from transport import Web, install_proxy, ORIGINAL_CONNECT, exact
from uplink_dns import install_dns
from backend import clean_error


class UplinkDNS(unittest.TestCase):
    def setUp(self):
        self.original = socket.getaddrinfo
        self.directory = tempfile.TemporaryDirectory()
        self.lease = Path(self.directory.name) / 'lease.json'

    def tearDown(self):
        socket.getaddrinfo = self.original
        install_proxy('')
        self.directory.cleanup()

    def test_web_uses_uplink_dns_when_mgu_system_dns_cannot_resolve_vk(self):
        dns = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        dns.bind(('127.0.0.1', 0))
        dns.settimeout(3)
        self.lease.write_text(json.dumps({'dns': ['127.0.0.1:' + str(dns.getsockname()[1])]}))
        queries = []

        def answer():
            query, client = dns.recvfrom(512)
            queries.append(query)
            answer = b'\xc0\x0c' + struct.pack('>HHIH', 1, 1, 60, 4) + socket.inet_aton('192.0.2.7')
            dns.sendto(query[:2] + b'\x81\x80\x00\x01\x00\x01\x00\x00\x00\x00' + query[12:] + answer, client)

        worker = threading.Thread(target=answer, daemon=True)
        worker.start()
        base = self.original

        def mgu_dns(host, *args, **kwargs):
            if host == 'api.vkvideo.ru':
                raise socket.gaierror(socket.EAI_AGAIN, 'Temporary failure in name resolution')
            return base(host, *args, **kwargs)

        with mock.patch('socket.getaddrinfo', mgu_dns):
            with self.assertRaises(socket.gaierror):
                socket.getaddrinfo('api.vkvideo.ru', 443)
            web = Web(lease_file=str(self.lease))
            self.assertEqual(socket.getaddrinfo('api.vkvideo.ru', 443, 0, socket.SOCK_STREAM)[0][4], ('192.0.2.7', 443))
            self.assertEqual(socket.getaddrinfo('api.vkvideo.ru', 443)[0][4][0], '192.0.2.7')
            self.assertEqual(socket.getaddrinfo('127.0.0.2', 1065)[0][4], ('127.0.0.2', 1065))
            self.assertEqual(web.context.verify_mode, __import__('ssl').CERT_REQUIRED)
        worker.join(3)
        dns.close()
        self.assertEqual(len(queries), 1)

    def test_wireguard_keeps_name_resolution_inside_socks_and_clears_direct_dns(self):
        self.lease.write_text('{"dns":["192.0.2.53"]}')
        Web(lease_file=str(self.lease))
        self.assertIsNot(socket.getaddrinfo, self.original)
        Web('socks5h://127.0.0.2:1065', lease_file=str(self.lease))
        self.assertIs(socket.getaddrinfo, self.original)

    def test_missing_lease_restores_system_dns(self):
        self.lease.write_text('{"dns":["192.0.2.53"]}')
        install_dns(str(self.lease))
        self.lease.unlink()
        self.assertEqual(install_dns(str(self.lease)), [])
        self.assertIs(socket.getaddrinfo, self.original)

    def test_dns_error_has_a_recovery_action(self):
        message = clean_error(socket.gaierror(socket.EAI_AGAIN, 'Temporary failure in name resolution'))
        self.assertIn('WireGuard', message)
        self.assertNotIn('Errno', message)


class SocksTransport(unittest.TestCase):
    def tearDown(self):
        install_proxy('')

    def test_dns_name_is_sent_to_socks_without_local_resolution(self):
        listener = socket.socket()
        listener.bind(('127.0.0.2', 0)); listener.listen(1)
        port = listener.getsockname()[1]
        seen = []
        def server():
            conn, _ = listener.accept()
            with conn:
                self.assertEqual(exact(conn, 3), b'\x05\x01\x00')
                conn.sendall(b'\x05\x00')
                header = exact(conn, 4)
                seen.append(header)
                count = exact(conn, 1)[0]
                seen.append(exact(conn, count).decode())
                exact(conn, 2)
                conn.sendall(b'\x05\x00\x00\x01\x7f\x00\x00\x01\x01\xbb')
        worker = threading.Thread(target=server, daemon=True); worker.start()
        install_proxy('socks5h://127.0.0.2:' + str(port))
        with socket.create_connection(('must-not-resolve.invalid', 443), timeout=2):
            pass
        worker.join(3); listener.close()
        self.assertEqual(seen, [b'\x05\x01\x00\x03', 'must-not-resolve.invalid'])
        with self.assertRaises(OSError):
            socket.create_connection(('must-not-resolve.invalid', 443), timeout=1)
        self.assertIsNot(socket.create_connection, ORIGINAL_CONNECT)

    def test_proxy_selection_cannot_redirect_to_an_external_proxy(self):
        for proxy in ['http://127.0.0.2:1065', 'socks5h://evil.test:1065', 'socks5h://user:pass@127.0.0.2:1065']:
            with self.assertRaises(ValueError):
                install_proxy(proxy)


if __name__ == '__main__':
    unittest.main()
