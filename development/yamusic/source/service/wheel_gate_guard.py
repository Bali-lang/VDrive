#!/usr/bin/env python3
"""Manage the optional, last EnvironmentFile of hmi.service."""
import argparse
from contextlib import contextmanager
import fcntl
import json
import mmap
import os
from pathlib import Path
import re
import shlex
import stat
import struct
import subprocess
import tempfile
import time
import uuid


UNIT = 'hmi.service'
BASE = Path('/var/opt/maga-yamusic-d')
HOOK = b'_ZN9CommonAPI6SomeIP10Connection18handleProxyReceiveERKSt10shared_ptrIN7vsomeip7messageEE'
LOADER_VARS = {'LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT'}
PATH_WORD = r'[a-zA-Z0-9_./+@-]+'
FILE_ENTRY = re.compile(r'(/' + PATH_WORD + r') \(ignore_errors=(yes|no)\)')
ERRORS = (OSError, ValueError, struct.error, subprocess.SubprocessError)


def output(command, env=None):
    return subprocess.check_output(command, env=env, stderr=subprocess.PIPE, timeout=5, encoding='utf-8')


def show(systemctl, *names):
    command = [systemctl, 'show', UNIT, '--all', '--no-pager']
    for name in names:
        command += ['-p', name]
    fields, files = {}, []
    for line in output(command).splitlines():
        key, sep, value = line.partition('=')
        if sep and key in ('EnvironmentFiles', 'EnvironmentFile') and 'EnvironmentFiles' in names:
            while value:
                match = FILE_ENTRY.match(value)
                if not match:
                    raise ValueError('ambiguous HMI EnvironmentFile')
                files.append((Path(match[1]), match[2] == 'yes'))
                value = value[match.end():].lstrip()
        elif sep and key in names and key not in fields:
            fields[key] = value
        else:
            raise ValueError('unexpected systemctl show output')
    return fields, files


def assignments(text):
    """Conservative one-line subset of systemd's EnvironmentFile grammar."""
    result = {}
    if '\0' in text:
        raise ValueError('invalid environment file')
    for line in text.split('\n'):
        line = line.strip(' \t\r')
        if not line or line.startswith(('#', ';')):
            if line.endswith('\\'):
                raise ValueError('continued environment comment')
            continue
        name, sep, value = line.partition('=')
        name, value = name.strip(), value.strip(' \t\r')
        if not sep or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', name) or '\\' in value:
            raise ValueError('unsupported environment assignment')
        if value.startswith(('"', "'")):
            if len(value) < 2 or value[-1] != value[0] or value[0] in value[1:-1]:
                raise ValueError('ambiguous quoted environment value')
            value = value[1:-1]
        elif '"' in value or "'" in value:
            raise ValueError('ambiguous environment value')
        if name in LOADER_VARS:
            result[name] = value
    return result


def read_envfile(path):
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_CLOEXEC)
    with os.fdopen(fd, 'rb') as stream:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            raise ValueError('non-regular EnvironmentFile')
        return assignments(stream.read().decode('utf-8'))


def unit_environment(args):
    fields, files = show(args.systemctl, 'LoadState', 'Environment', 'EnvironmentFiles',
                         'PassEnvironment', 'UnsetEnvironment')
    if fields.get('LoadState') != 'loaded' or 'Environment' not in fields:
        raise ValueError('HMI environment unavailable')
    if files.count((args.env_file, True)) != 1 or files[-1] != (args.env_file, True):
        raise ValueError('wheel EnvironmentFile must be optional and last on hmi.service')
    for prop in ('PassEnvironment', 'UnsetEnvironment'):
        for word in shlex.split(fields.get(prop, '')):
            if word == '[unprintable]' or word.split('=')[0] in LOADER_VARS:
                raise ValueError('ambiguous HMI ' + prop)

    # A manager-wide setting can be present even without a unit Environment=.
    manager = output([args.systemctl, 'show-environment'])
    env = assignments(manager)
    direct = fields['Environment']
    if '\\' in direct or '[unprintable]' in direct:
        raise ValueError('unprintable HMI Environment')
    for word in shlex.split(direct):
        key, sep, value = word.partition('=')
        if not sep or not re.fullmatch(r'[A-Za-z_][A-Za-z0-9_]*', key):
            raise ValueError('ambiguous HMI Environment')
        if key in LOADER_VARS:
            env[key] = value
    # Preserve the effective value, including order and explicit resets. A later
    # file replaces an earlier assignment, exactly as for HMI without this guard.
    for path, _ in files[:-1]:
        if path == args.env_file:
            raise ValueError('duplicate wheel EnvironmentFile')
        # Even an optional missing input may be generated just before HMI starts.
        env.update(read_envfile(path))
    return env


def exports_hook(path):
    """Read the defined public function in ELF64 .dynsym. No binutils on the MGU required."""
    sections = struct.Struct('<IIQQQQIIQQ')
    symbols = struct.Struct('<IBBHQQ')
    with path.open('rb') as source, mmap.mmap(source.fileno(), 0, access=mmap.ACCESS_READ) as elf:
        if elf[:7] != b'\x7fELF\x02\x01\x01' or struct.unpack_from('<HH', elf, 16) != (3, 62):
            return False
        shoff, = struct.unpack_from('<Q', elf, 40)
        size, count = struct.unpack_from('<HH', elf, 58)
        if size != sections.size or shoff + size * count > len(elf):
            return False
        headers = [sections.unpack_from(elf, shoff + i * size) for i in range(count)]
        for _, kind, _, _, offset, length, link, _, _, entsize in headers:
            if kind != 11:  # SHT_DYNSYM
                continue
            if (link >= count or headers[link][1] != 3 or entsize != symbols.size or
                    length % entsize or offset + length > len(elf)):
                return False
            strings, strsize = headers[link][4:6]
            if strings + strsize > len(elf):
                return False
            for name, info, other, index, _, _ in symbols.iter_unpack(elf[offset:offset + length]):
                if info not in (0x12, 0x22) or other & 3 or not 0 < index < count:
                    continue
                if name + len(HOOK) < strsize and elf[strings + name:strings + name + len(HOOK) + 1] == HOOK + b'\0':
                    return True
    return False


def preload_line(args):
    env = unit_environment(args)
    ours = str(args.library)
    if not args.library.is_absolute() or not re.fullmatch(PATH_WORD, ours) or not exports_hook(args.library):
        raise ValueError('wheel library path or export unavailable')
    existing = [s for s in re.split(r'[ :]+', env.get('LD_PRELOAD', '')) if s]
    if any(not re.fullmatch(PATH_WORD, word) for word in existing) or env.get('LD_AUDIT'):
        raise ValueError('unsupported preload or audit setting')
    loader_env = {'LC_ALL': 'C'}
    if env.get('LD_LIBRARY_PATH'):
        if any(not re.fullmatch('/' + PATH_WORD, p) for p in env['LD_LIBRARY_PATH'].split(':')):
            raise ValueError('ambiguous library search path')
        loader_env['LD_LIBRARY_PATH'] = env['LD_LIBRARY_PATH']
    # Resolve actual startup dependencies of this HMI, without running its main,
    # preload constructors or a firmware DSO inside the privileged Python guard.
    loader = next((p for p in ('/lib/ld-linux-x86-64.so.2', '/lib64/ld-linux-x86-64.so.2')
                   if os.path.isfile(p)), None)
    if not loader:
        raise ValueError('x86-64 loader unavailable')
    listing = output([loader, '--list', str(args.hmi)], loader_env)
    providers = set()
    for line in listing.splitlines():
        match = re.fullmatch(r'\s*(?:[^ ]+ => )?(/[^\n]+) \(0x[0-9a-fA-F]+\)', line)
        if match:
            path = Path(match[1])
            if re.fullmatch(r'libCommonAPI-SomeIP\.so(?:\.\d+)*', path.name):
                providers.add(path.resolve())
    if '=> not found' in listing or len(providers) != 1 or not exports_hook(providers.pop()):
        raise ValueError('HMI does not resolve a verified CommonAPI-SomeIP receive ABI')
    return 'LD_PRELOAD=' + ':'.join([s for s in existing if s != ours] + [ours]) + '\n'


def remove(path):
    try:
        path.unlink()
    except FileNotFoundError:
        pass


def write_private(path, value):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            stream.write(value.encode('utf-8'))
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(temp, path)
        finally:
            remove(temp)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


@contextmanager
def state_lock(path):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def read_state(path):
    try:
        state = json.loads(path.read_text())
    except FileNotFoundError:
        return {'boot_id': None, 'strikes': 0, 'failed': False}
    if (not isinstance(state, dict) or set(state) != {'boot_id', 'strikes', 'failed'} or
            not isinstance(state['boot_id'], str) or type(state['strikes']) is not int or
            not 0 <= state['strikes'] <= 2 or type(state['failed']) is not bool):
        raise ValueError('invalid wheel boot state')
    uuid.UUID(state['boot_id'])
    return state


def boot(args, boot_id, state):
    same_boot = state['boot_id'] == boot_id
    if (same_boot and state['failed']) or (not same_boot and state['strikes'] >= 2):
        remove(args.env_file)
        return 'disabled after unconfirmed HMI start'
    line = preload_line(args)
    if not same_boot:
        attempt = dict(boot_id=boot_id, strikes=state['strikes'] + 1, failed=False)
        write_private(args.state, json.dumps(attempt) + '\n')
    write_private(args.env_file, line)
    return 'armed for hmi.service'


def running_hmi(args):
    fields, _ = show(args.systemctl, 'ActiveState', 'MainPID')
    pid = fields.get('MainPID', '')
    if fields.get('ActiveState') != 'active' or not pid.isdigit() or int(pid) <= 0:
        return None
    proc = args.proc / pid
    if not os.path.samefile(proc / 'exe', args.hmi):
        return None
    # /proc/PID/stat's second field is parenthesized and can contain spaces.
    ticks = (proc / 'stat').read_text().rpartition(')')[2].split()
    if len(ticks) < 20 or not ticks[19].isdigit():
        return None
    library = args.library.stat()
    with (proc / 'maps').open() as maps:
        for line in maps:
            entry = line.rstrip('\n').split(None, 5)
            if len(entry) != 6 or 'x' not in entry[1] or entry[5].endswith(' (deleted)'):
                continue
            major, minor = entry[3].split(':')
            if (int(major, 16), int(minor, 16), int(entry[4])) == (
                    os.major(library.st_dev), os.minor(library.st_dev), library.st_ino):
                return pid, ticks[19]
    return None


def check(args):
    # Do not hold a lock over the health window. A reset can cancel this attempt.
    with state_lock(args.state):
        initial = read_state(args.state)
        if initial['boot_id'] != boot_identifier(args) or not initial['strikes'] or initial['failed']:
            return 'no pending HMI check'
    time.sleep(90)
    with state_lock(args.state):
        if read_state(args.state) != initial or initial['boot_id'] != boot_identifier(args):
            return 'HMI check superseded'
        try:
            process = running_hmi(args)
            uptime = float((args.proc / 'uptime').read_text().split()[0])
            healthy = process is not None and uptime - int(process[1]) / os.sysconf('SC_CLK_TCK') >= 90
        except ERRORS:
            healthy = False
        if healthy:
            initial['strikes'] = 0
        else:
            remove(args.env_file)
            initial['failed'] = True
        write_private(args.state, json.dumps(initial) + '\n')
        return 'HMI healthy with wheel library' if healthy else 'HMI check failed, wheel preload withdrawn'


def boot_identifier(args):
    return str(uuid.UUID((args.proc / 'sys/kernel/random/boot_id').read_text().strip()))


def run(args):
    try:
        if args.action == 'check':
            return check(args)
        with state_lock(args.state):
            try:
                if args.action == 'reset':
                    remove(args.env_file)
                    remove(args.state)
                    return 'guard reset'
                return boot(args, boot_identifier(args), read_state(args.state))
            except ERRORS as error:
                if args.action == 'boot':
                    remove(args.env_file)
                return 'wheel guard inactive: ' + str(error)
    except ERRORS as error:
        # These are optional oneshots. HMI can start with its original environment.
        if args.action == 'boot':
            remove(args.env_file)
        return 'wheel guard inactive: ' + str(error)


def options(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action', choices=('boot', 'check', 'reset'))
    parser.add_argument('--state', type=Path, default=BASE / 'state/wheel-gate-boot.json')
    parser.add_argument('--env-file', type=Path, default=Path('/run/yamusic-wheel-gate.env'))
    parser.add_argument('--library', type=Path, default=BASE / 'current/vendor/yamusic-wheel-gate.so')
    parser.add_argument('--hmi', type=Path, default=Path('/usr/bin/HmiMain3D'))
    parser.add_argument('--proc', type=Path, default=Path('/proc'))
    parser.add_argument('--systemctl', default='systemctl')
    return parser.parse_args(argv)


if __name__ == '__main__':
    print(run(options()))
