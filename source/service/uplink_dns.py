# SPDX-License-Identifier: GPL-3.0-or-later
"""DNS from MGU Store's uplink lease, adapted from RideTube's ytfetch.py."""
import ipaddress
import json
import os
import socket
import struct
import time

LEASE = '/run/mgu-uplink/lease.json'


def _skip_name(packet, offset):
    while True:
        count = packet[offset]
        if count & 0xc0 == 0xc0:
            if offset + 1 >= len(packet):
                raise ValueError('Incomplete DNS name')
            return offset + 2
        if count == 0:
            return offset + 1
        if count > 63:
            raise ValueError('Invalid DNS label')
        offset += count + 1


def _server(server):
    if server.startswith('['):
        host, _, port = server[1:].partition(']')
        port = int(port[1:]) if port.startswith(':') else 53
    elif server.count(':') == 1:
        host, port = server.split(':')
        port = int(port)
    else:
        host, port = server, 53
    ipaddress.ip_address(host)
    if not 0 < port < 65536:
        raise ValueError('Invalid DNS port')
    return host, port


def resolve_a(host, servers, timeout=3):
    labels = host.rstrip('.').encode('idna').split(b'.')
    if any(not label or len(label) > 63 for label in labels):
        raise socket.gaierror(socket.EAI_NONAME, 'Invalid DNS name')
    transaction = os.urandom(2)
    question = (transaction + b'\x01\x00\x00\x01\x00\x00\x00\x00\x00\x00'
                + b''.join(bytes([len(label)]) + label for label in labels)
                + b'\x00\x00\x01\x00\x01')
    error = 'no DNS server'
    for server in servers:
        try:
            address = _server(server)
            family = socket.AF_INET6 if ':' in address[0] else socket.AF_INET
            with socket.socket(family, socket.SOCK_DGRAM) as sock:
                sock.settimeout(timeout)
                sock.connect(address)
                sock.send(question)
                deadline = time.monotonic() + timeout
                while True:
                    sock.settimeout(max(0.001, deadline - time.monotonic()))
                    reply = sock.recv(4096)
                    if reply[:2] == transaction:
                        break
                    if time.monotonic() >= deadline:
                        raise TimeoutError('DNS response timed out')
                if len(reply) < 12 or not reply[2] & 0x80 or reply[2] & 2 or reply[3] & 15:
                    raise ValueError('DNS server returned no complete answer')
                offset = 12
                for _ in range(struct.unpack_from('>H', reply, 4)[0]):
                    offset = _skip_name(reply, offset) + 4
                addresses = []
                for _ in range(struct.unpack_from('>H', reply, 6)[0]):
                    offset = _skip_name(reply, offset)
                    kind, cls, _, length = struct.unpack_from('>HHIH', reply, offset)
                    offset += 10
                    if offset + length > len(reply):
                        raise ValueError('Incomplete DNS record')
                    if kind == 1 and cls == 1 and length == 4:
                        addresses.append(socket.inet_ntoa(reply[offset:offset + 4]))
                    offset += length
                if addresses:
                    return addresses
                error = 'no A record'
        except (OSError, ValueError, IndexError, struct.error) as exc:
            error = str(exc)
    raise socket.gaierror(socket.EAI_AGAIN, host + ': uplink DNS: ' + error)


def lease_servers(lease):
    try:
        with open(lease) as file:
            return [server for server in json.load(file).get('dns', []) if isinstance(server, str)]
    except (OSError, ValueError, AttributeError, TypeError):
        return []


def install_dns(lease=LEASE, enabled=True):
    # Restore the base resolver when a worker changes route or the lease is gone.
    original = getattr(socket.getaddrinfo, '_uplink_original', socket.getaddrinfo)
    socket.getaddrinfo = original
    servers = lease_servers(lease) if enabled else []
    if not servers:
        return []
    cache = {}

    def getaddrinfo(host, port, family=0, type=0, proto=0, flags=0):
        name = host.decode() if isinstance(host, bytes) else host
        literal = False
        try:
            ipaddress.ip_address(name)
            literal = True
        except (ValueError, TypeError):
            pass
        if not name or name == 'localhost' or literal or family == socket.AF_INET6:
            return original(host, port, family, type, proto, flags)
        if name not in cache:
            cache[name] = resolve_a(name, servers)
        return [(socket.AF_INET, type or socket.SOCK_STREAM, proto, '', (ip, int(port or 0)))
                for ip in cache[name]]

    getaddrinfo._uplink_original = original
    socket.getaddrinfo = getaddrinfo
    return servers
