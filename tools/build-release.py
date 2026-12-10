#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Rebuild and verify the reviewed VDrive release; never changes source/."""
import hashlib
import io
import json
from pathlib import Path
import re
import subprocess
import sys
import tarfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def inventory(root):
    result = {}
    for p in sorted(root.rglob('*')):
        if p.is_symlink():
            raise ValueError('Symlink in source tree: ' + str(p.relative_to(root)))
        if p.is_file() and '__pycache__' not in p.parts and p.suffix != '.pyc':
            result[p.relative_to(root).as_posix()] = {
                'sha256': sha(p.read_bytes()),
                'mode': '0755' if p.stat().st_mode & 0o111 else '0644'}
    return result


def check_source(root, cfg):
    files = inventory(root)
    digest = sha(json.dumps(files, sort_keys=True, separators=(',', ':')).encode())
    if len(files) != cfg['sourceFileCount'] or digest != cfg['sourceInventorySha256']:
        raise ValueError('Source differs from the reviewed release.json snapshot')


def scan_private_material(root):
    patterns = [
        rb'github_pat_[A-Za-z0-9_]{70,}',
        rb'gh[pousr]_[A-Za-z0-9]{35,}',
        rb'-----BEGIN (?:OPENSSH |RSA |EC |DSA )?PRIVATE KEY-----',
        rb'(?m)^PrivateKey\s*=\s*[A-Za-z0-9+/]{40,}={0,2}\s*$']
    excluded = {'.git', 'dist', '__pycache__', 'private'}
    findings = []
    for p in root.rglob('*'):
        if p.is_file() and not excluded.intersection(p.relative_to(root).parts):
            if p.is_symlink():
                raise ValueError('Unexpected symlink: ' + str(p.relative_to(root)))
            data = p.read_bytes()
            if any(re.search(pattern, data) for pattern in patterns):
                findings.append(p.relative_to(root).as_posix())
    if findings:
        # Do not include any matched credential bytes in errors or logs.
        raise ValueError('Credential-shaped material requires review in: ' + ', '.join(findings))


def build():
    cfg = json.loads((ROOT / 'release.json').read_text())
    version = cfg['version']
    if not re.fullmatch(r'\d+\.\d+\.\d+', version):
        raise ValueError('Invalid release version')
    source = ROOT / cfg['sourceDirectory']
    binaries = ROOT / cfg['binaryDirectory']
    check_source(source, cfg)
    scan_private_material(ROOT)
    pins = json.loads((source / 'release/binaries.json').read_text())
    for name, expected in pins.items():
        if sha((binaries / name).read_bytes()) != expected:
            raise ValueError('Unreviewed binary input: ' + name)
    out = ROOT / 'dist'
    out.mkdir(exist_ok=True)
    target = out / cfg['usbArchive']['name']
    second = out / ('reproducible-' + target.name)
    for path in (target, second):
        subprocess.run([sys.executable, str(source / 'tools/build.py'), str(binaries), str(path)], check=True)
        data = path.read_bytes()
        if len(data) != cfg['usbArchive']['size'] or sha(data) != cfg['usbArchive']['sha256']:
            raise ValueError('Rebuilt installer differs from the reviewed release')
    if target.read_bytes() != second.read_bytes():
        raise ValueError('Two release builds differ')
    second.unlink()
    assets = [target]
    with zipfile.ZipFile(target) as z:
        catalog = json.loads(z.read('mgu-repo/vkvideo/catalog.json'))
        if {c['id'] for c in catalog['components']} != set(cfg['components']):
            raise ValueError('Unexpected component set')
        for row in catalog['components']:
            name = row['artifact']['name']
            data = z.read('mgu-repo/vkvideo/' + name)
            expected = cfg['components'][row['id']]
            if row['version'] != version or len(data) != expected['size'] or sha(data) != expected['sha256']:
                raise ValueError('Component mismatch: ' + row['id'])
            dest = out / name
            dest.write_bytes(data)
            assets.append(dest)
            if row['kind'] == 'tool':
                with tarfile.open(fileobj=io.BytesIO(data), mode='r:gz') as t:
                    corresponding = t.extractfile('files/corresponding-source.tgz').read()
                dest = out / ('VDrive-' + version + '-corresponding-source.tgz')
                dest.write_bytes(corresponding)
                assets.append(dest)
            row['description'] = 'Unofficial VDrive for VK Video on BMW MGU; independent of VK and BMW.'
            row['texts'] = {'ru': {'title': row['title'], 'description':
                'Неофициальное приложение VDrive для VK Видео. Независимый проект, не связанный с VK и BMW.'}}
        icon = z.read('mgu-repo/vkvideo/maga_vkvideo.png')
        icon_name = 'maga_vkvideo-' + sha(icon)[:12] + '.png'
        (out / icon_name).write_bytes(icon)
        for row in catalog['components']:
            if row['kind'] == 'app':
                row['icon'] = icon_name
                row['iconSha256'] = sha(icon)
    frozen_documents = cfg.get('releaseDocumentsDirectory')
    for rel in ['LICENSE', 'THIRD_PARTY_LICENSES', 'docs/LEGAL.ru.txt',
                'docs/PRIVACY.ru.txt', 'docs/INSTALL.ru.txt']:
        dest = out / Path(rel).name
        document = ROOT / frozen_documents / Path(rel).name if frozen_documents else ROOT / rel
        if not document.resolve().is_relative_to(ROOT) or document.is_symlink():
            raise ValueError('Unsafe release document path')
        dest.write_bytes(document.read_bytes())
        assets.append(dest)
    notes = ('VDrive ' + version + '\n\n'
        'Независимое неофициальное приложение; не связано с VK и BMW.\n'
        + cfg['releaseNote'] + '\n'
        'После обновления включите Автоплей, если нужен автоматический следующий ролик.\n\n'
        'Исходники, лицензии и правовые уведомления приложены к выпуску.\n'
        'Пакеты приложения и службы сверены с исходниками этого выпуска; аппаратная проверка не заявляется.\n')
    (out / 'release-notes.txt').write_text(notes)
    (out / 'catalog.base.json').write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + '\n')
    checksums = ''.join(sha(p.read_bytes()) + '  ' + p.name + '\n' for p in sorted(assets))
    sums = out / 'SHA256SUMS'
    sums.write_text(checksums)
    assets.append(sums)
    manifest = {'version': version, 'assets': {p.name: {'sha256': sha(p.read_bytes()),
        'size': p.stat().st_size} for p in assets}, 'icon': icon_name,
        'catalogBaseSha256': sha((out / 'catalog.base.json').read_bytes()),
        'releaseNotesSha256': sha((out / 'release-notes.txt').read_bytes()),
        'iconSha256': sha(icon), 'iconSize': len(icon),
        'releaseConfigSha256': sha((ROOT / 'release.json').read_bytes())}
    (out / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    print('Verified source, binary inputs, both packages and two identical installer builds.')
    return manifest


if __name__ == '__main__':
    try:
        build()
    except (ValueError, OSError, subprocess.CalledProcessError) as e:
        raise SystemExit(str(e))
