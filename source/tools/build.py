#!/usr/bin/env python3
"""Build the VDrive Store USB ZIP from this source tree and its pinned binaries."""
import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path, PurePosixPath
import tarfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
VERSION = '1.2.0'
EPOCH = 1795651200  # 2026-11-26 00:00:00 UTC


def digest(data):
    return hashlib.sha256(data).hexdigest()


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + '\n').encode()


def tree(root):
    files = {}
    for path in sorted(root.rglob('*')):
        if path.is_symlink():
            raise ValueError('Unexpected symlink: ' + str(path))
        if path.is_file() and '__pycache__' not in path.parts and path.suffix != '.pyc':
            files[path.relative_to(root).as_posix()] = (path.read_bytes(), 0o755 if path.stat().st_mode & 0o111 else 0o644)
    return files


def archive(files):
    result = io.BytesIO()
    directories = {str(parent) for name in files for parent in PurePosixPath(name).parents if str(parent) != '.'}
    with gzip.GzipFile(filename='', mode='wb', fileobj=result, mtime=EPOCH) as compressed:
        with tarfile.open(fileobj=compressed, mode='w', format=tarfile.USTAR_FORMAT) as tar:
            for name in sorted(files.keys() | directories):
                member = tarfile.TarInfo(name)
                member.mtime = EPOCH
                if name in directories:
                    member.type, member.mode = tarfile.DIRTYPE, 0o755
                    tar.addfile(member)
                else:
                    data, member.mode = files[name]
                    member.size = len(data)
                    tar.addfile(member, io.BytesIO(data))
    return result.getvalue()


def build(binaries, output):
    if ROOT == output.parent or ROOT in output.parents:
        raise ValueError('Write the ZIP outside the source tree')
    files = tree(ROOT)
    layout = json.loads(files['release/app-map.json'][0])
    app = archive({'package/' + name: files[src] for name, src in layout.items()})
    source = archive(files)
    tool = json.loads(files['release/tool.json'][0])
    inputs = json.loads(files['release/binaries.json'][0])
    entries = {}
    for row in tool['files']:
        name = row['path']
        if name in inputs:
            data = (binaries / name).read_bytes()
            if digest(data) != inputs[name]:
                raise ValueError('Binary hash mismatch: ' + name)
        elif name == 'corresponding-source.tgz':
            data = source
        else:
            data = files['service/' + name][0]
        row['sha256'] = digest(data)
        entries['files/' + name] = data, int(row['mode'], 8)
    entries['component.json'] = encoded(tool), 0o644
    for unit in tool['units']:
        entries['units/' + unit['name']] = files['service/systemd/' + unit['name']]
    archives = {tool['id']: archive(entries), 'maga_vkvideo': app}
    catalog = json.loads(files['release/catalog.json'][0])
    repo = 'mgu-repo/vkvideo/'
    zipped = {'INSTALL.txt': files['docs/INSTALL.txt'][0], repo + 'maga_vkvideo.png': files['release/maga_vkvideo.png'][0]}
    for component in catalog['components']:
        name = component['id'] + '@' + VERSION + '.tgz'
        data = archives[component['id']]
        zipped[repo + name] = data
        component['artifact'] = dict(name=name, url=name, sha256=digest(data), size=len(data))
    zipped[repo + 'catalog.json'] = encoded(catalog)
    with zipfile.ZipFile(output, 'w', compression=zipfile.ZIP_DEFLATED) as release:
        for name in sorted(zipped):
            entry = zipfile.ZipInfo(name, (2026, 11, 26, 0, 0, 0))
            entry.create_system, entry.external_attr = 3, 0o100644 << 16
            release.writestr(entry, zipped[name], compress_type=zipfile.ZIP_DEFLATED)
    print(digest(output.read_bytes()), output)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('binary_directory', type=Path)
    parser.add_argument('output_zip', type=Path)
    args = parser.parse_args()
    build(args.binary_directory.resolve(), args.output_zip.resolve())
