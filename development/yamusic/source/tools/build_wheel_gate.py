#!/usr/bin/env python3
"""Build the ID7 wheel interposer with the x86-64 GCC 7 / glibc 2.27 sysroot."""
import argparse
import os
from pathlib import Path
import re
import subprocess
import tempfile


ROOT = Path(__file__).resolve().parents[1]
SOURCE = ROOT / 'service/native/wheel_gate.cpp'
OUTPUT = ROOT / 'service/vendor/yamusic-wheel-gate.so'
SYMBOL = '_ZN9CommonAPI6SomeIP10Connection18handleProxyReceiveERKSt10shared_ptrIN7vsomeip7messageEE'


def compat_headers():
    if os.environ.get('VSOMEIP_COMPAT_INCLUDE'):
        return Path(os.environ['VSOMEIP_COMPAT_INCLUDE'])
    bundled = ROOT / 'service/vendor/vsomeip-include/interface/compat'
    if (bundled / 'vsomeip/message.hpp').is_file():
        return bundled
    for repo in ('idrive7-apps', 'idrive7-g05-probe'):
        directory = ROOT.parent / 'analysis' / repo / 'kit/renderd/inputgate/vsomeip-include/interface/compat'
        if (directory / 'vsomeip/message.hpp').is_file():
            return directory
    raise FileNotFoundError('set VSOMEIP_COMPAT_INCLUDE to the vsomeip v2 interface/compat directory')


def sysroot_path():
    return Path(os.environ.get('MGU_SYSROOT', '/tmp/vk034-build/sysroot')).resolve()


def toolchain(sysroot, include):
    bindir = sysroot / 'usr/bin'
    libdir = sysroot / 'usr/lib/x86_64-linux-gnu'
    env = dict(os.environ, LD_LIBRARY_PATH=str(libdir), LC_ALL='C')
    cxx = [str(bindir / 'x86_64-linux-gnu-g++-7'), '--sysroot=' + str(sysroot),
           '-B' + str(sysroot / 'usr/lib/gcc/x86_64-linux-gnu/7') + '/', '-B' + str(bindir) + '/',
           '-L' + str(libdir), '-L' + str(sysroot / 'lib/x86_64-linux-gnu'),
           '-std=c++14', '-I' + str(include)]
    return cxx, env


def build(sysroot, include, output):
    cxx, env = toolchain(sysroot, include)
    bindir = sysroot / 'usr/bin'
    with tempfile.TemporaryDirectory(dir=output.parent) as work:
        library = Path(work) / output.name
        exports = Path(work) / 'exports.map'
        exports.write_text('{ global: ' + SYMBOL + '; local: *; };\n')
        subprocess.run(cxx + ['-O2', '-Wall', '-Wextra', '-Werror', '-fPIC', '-fvisibility=hidden',
                              '-fvisibility-inlines-hidden', '-shared', '-Wl,-s,-z,defs,-z,relro,-z,now',
                              '-Wl,--version-script=' + str(exports), '-Wl,-soname,yamusic-wheel-gate.so',
                              str(SOURCE), '-o', str(library), '-pthread', '-ldl'], env=env, check=True)
        abi = subprocess.check_output([str(bindir / 'readelf'), '-W', '-V', str(library)], env=env, text=True)
        versions = set(re.findall(r'\bGLIBC_([\w.]+)', abi))
        if not versions or any(not re.fullmatch(r'\d+(?:\.\d+)+', v) or
                               tuple(map(int, v.split('.'))) > (2, 27) for v in versions):
            raise ValueError('unexpected GLIBC requirements: ' + repr(versions))
        public = subprocess.check_output([str(bindir / 'nm'), '-D', '--defined-only', '-P', str(library)],
                                         env=env, text=True).splitlines()
        if len(public) != 1 or public[0].split()[:2] != [SYMBOL, 'T']:
            raise ValueError('unexpected public ABI: ' + repr(public))
        library.chmod(0o644)
        os.replace(library, output)
    print('{} ({} bytes), GLIBC {}'.format(output, output.stat().st_size, ', '.join(sorted(versions))))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--sysroot', type=Path, default=sysroot_path())
    parser.add_argument('--include', type=Path)
    parser.add_argument('--output', type=Path, default=OUTPUT)
    args = parser.parse_args()
    build(args.sysroot.resolve(), args.include or compat_headers(), args.output)
