#!/usr/bin/env python3
"""Build reproducible USB packages, with no BMW SDK or account data."""
import argparse
import gzip
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
APP = 'maga_yamusic'
VERSION = json.loads((ROOT / 'apps' / APP / 'app.json').read_text())['version']
EPOCH = 1795392000


def digest(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def archive(folder, target, prefix=''):
    with target.open('wb') as raw, gzip.GzipFile(fileobj=raw, mode='wb', filename='', mtime=EPOCH) as compressed:
        with tarfile.open(fileobj=compressed, mode='w', format=tarfile.PAX_FORMAT) as tar:
            for path in sorted(folder.rglob('*')):
                if not path.is_file() or '__pycache__' in path.parts or path.suffix == '.pyc':
                    continue
                relative = str(path.relative_to(folder))
                info = tarfile.TarInfo(prefix + relative)
                info.size = path.stat().st_size
                info.mode = 0o755 if path.name in ('ytdec', 'check.sh') else 0o644
                info.mtime = EPOCH
                tar.addfile(info, io.BytesIO(path.read_bytes()))


def reuse_native(artifact):
    """Keep the released native bytes only when all their sources still match."""
    with tarfile.open(artifact) as bundle:
        source_bytes = bundle.extractfile('files/corresponding-source.tgz').read()
        with tarfile.open(fileobj=io.BytesIO(source_bytes)) as source:
            inputs = [ROOT / 'tools/build_pcm.py', ROOT / 'tools/build_wheel_gate.py']
            for name in ('service/native', 'service/vendor/libsamplerate', 'service/vendor/vsomeip-include',
                         'service/vendor/minimp3', 'service/vendor/dr_flac'):
                # flac_file has its own build below; these inputs belong only
                # to the two legacy binaries being reused from the release.
                inputs.extend(p for p in (ROOT / name).rglob('*') if p.is_file() and p.name != 'flac_file.c')
            for path in inputs:
                if source.extractfile(str(path.relative_to(ROOT))).read() != path.read_bytes():
                    raise ValueError('Native input changed; rebuild instead: ' + str(path))
        verified = {}
        manifest = json.load(bundle.extractfile('component.json'))
        hashes = {f['path']: f['sha256'] for f in manifest['files']}
        for name in ('vendor/libympcm.so', 'vendor/yamusic-wheel-gate.so'):
            data = bundle.extractfile('files/' + name).read()
            actual = hashlib.sha256(data).hexdigest()
            if actual != hashes[name] or (ROOT / 'service' / name).read_bytes() != data:
                raise ValueError('Released native binary mismatch: ' + name)
            verified[name] = actual
    print(json.dumps({'nativeReuse': str(artifact), 'artifactSha256': digest(artifact), 'unchangedNative': verified}))


def main(args):
    node = os.environ.get('NODE', 'node')
    store = Path(os.environ['MGU_STORE'])
    dest = ROOT / 'dist'
    dest.mkdir(exist_ok=True)
    shutil.copy2(ROOT / 'service/wheel_inputs.js', ROOT / 'apps/maga_yamusic/wheel.js')
    shutil.copy2(ROOT / 'tools/diagnose_media.js', ROOT / 'service/diagnose_media.js')
    if args.reuse_native_from:
        reuse_native(args.reuse_native_from)
    else:
        # Rebuild the bundled codec against the car-compatible sysroot.
        subprocess.run([sys.executable, str(ROOT / 'tools/build_pcm.py')], check=True)
        wheel_env = dict(os.environ, VSOMEIP_COMPAT_INCLUDE=str(ROOT / 'service/vendor/vsomeip-include/interface/compat'))
        subprocess.run([sys.executable, str(ROOT / 'tools/build_wheel_gate.py')], check=True, env=wheel_env)
    subprocess.run([sys.executable, str(ROOT / 'tools/build_flac_file.py')], check=True)
    # RHMI uses the resource's pixel dimensions in the application's launcher.
    subprocess.run([node, str(ROOT / 'tools/build_icon.js')], check=True)
    sys.path.insert(0, str(ROOT / 'kit/tools'))
    spec = importlib.util.spec_from_file_location('vk_app_builder', ROOT / 'kit/tools/build.py')
    builder = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(builder)
    localize = builder.localize_spec
    def localize_release(manifest, language):
        result = localize(manifest, language)
        result['version'] = manifest['version']
        return result
    builder.localize_spec = localize_release
    # The kit copies these two files but does not execute them. They are build
    # placeholders, removed before packaging; the Store supplies the real SDK.
    with tempfile.TemporaryDirectory(prefix='vk-sdk-placeholder-') as tmp:
        sdk = Path(tmp)
        (sdk / 'index.js').write_text('throw new Error("Build placeholder, not a BMW SDK");\n')
        (sdk / 'package.json').write_text('{"name":"oap-sdk","version":"0.0.0"}\n')
        builder.SDK = str(sdk)
        builder.build(APP, language='ru')
    stage = dest / APP / 'source'
    shutil.rmtree(stage / 'node_modules/oap-sdk')
    app_file = dest / (APP + '@' + VERSION + '.tgz')
    archive(stage, app_file, 'package/')
    for mgu in dest.glob(APP + '@*.mgu'):
        mgu.unlink()
    component_path = ROOT / 'service/component.json'
    component = json.loads(component_path.read_text())
    component['files'] = []
    for file in sorted((ROOT / 'service').rglob('*')):
        if (not file.is_file() or file.name in ('component.json', 'corresponding-source.tgz') or 'systemd' in file.parts
                or '__pycache__' in file.parts or file.suffix == '.pyc'):
            continue
        rel = str(file.relative_to(ROOT / 'service'))
        component['files'].append({'path': rel, 'from': rel,
                                   'mode': '0755' if file.name in ('ytdec', 'check.sh') else '0644'})
    component['files'].extend([{'path': name, 'from': '../' + name, 'mode': '0644'}
                               for name in ('LICENSE', 'THIRD_PARTY_LICENSES')])
    component['files'].append({'path': 'corresponding-source.tgz', 'from': 'corresponding-source.tgz', 'mode': '0644'})
    component_path.write_text(json.dumps(component, ensure_ascii=False, indent=2) + '\n')
    # Include matching source and notices beside the service in its tool payload.
    # Excluding the decoder executable must not exclude vendor/ytdec's source folder.
    source = ROOT / 'service/corresponding-source.tgz'
    def source_ignore(directory, names):
        return [name for name in names if name == '__pycache__' or name.endswith('.pyc')
                or name in ('ytdlp.pyz', 'corresponding-source.tgz', 'vkride-back.so')
                or (name == 'ytdec' and (Path(directory) / name).is_file())]
    with tempfile.TemporaryDirectory(prefix='vk-source-') as tmp:
        src = Path(tmp)
        for name in ['service', 'apps', 'kit', 'tools', 'tests', 'docs']:
            shutil.copytree(ROOT / name, src / name, ignore=source_ignore)
        for name in ['LICENSE', 'THIRD_PARTY_LICENSES', 'README.md', 'UPSTREAM.json']:
            shutil.copy2(ROOT / name, src / name)
        archive(src, source)
    if (store / 'deploy/hu').is_file():
        subprocess.run([node, str(store / 'deploy/hu'), 'artifact', str(ROOT / 'service'), '--out', str(dest)], check=True)
    else:
        # The pinned official reader can pack a tool without the install CLI.
        subprocess.run([node, str(ROOT / 'tools/pack_service.js'), str(store), str(dest)], check=True)
    usb = dest / 'usb'
    if usb.exists():
        shutil.rmtree(usb)
    target = usb / 'mgu-repo/yamusic'
    target.mkdir(parents=True)
    components = []
    for name, kind, title, requires in [
        (APP, 'app', 'ЯDrive', {'maga-yamusic-d': '1.0.0', 'mgu-render': '0.6.11', 'mgu-inputgate': '1.0.0'}),
        ('maga-yamusic-d', 'tool', 'ЯDrive service', component['requires'])
    ]:
        file = dest / (name + '@' + VERSION + '.tgz')
        shutil.copy2(file, target / file.name)
        entry = {'id': name, 'kind': kind, 'version': VERSION, 'title': title,
                 'description': 'Яндекс Музыка для BMW MGU / iDrive 7', 'requires': requires,
                 'uninstallable': True, 'mguHmi': ['ID7'],
                 'artifact': {'name': file.name, 'size': file.stat().st_size, 'sha256': digest(file), 'url': file.name}}
        components.append(entry)
    shutil.copy2(ROOT / 'apps' / APP / 'icon.png', target / (APP + '.png'))
    components[0].update(icon=APP + '.png', iconSha256=digest(target / (APP + '.png')))
    (target / 'catalog.json').write_text(json.dumps({'schema': 2, 'components': components}, ensure_ascii=False, indent=2) + '\n')
    shutil.copy2(ROOT / 'docs/INSTALL.txt', usb / 'INSTALL.txt')
    shutil.copy2(ROOT / 'tools/diagnose.sh', usb / 'yamusic-mgu-diag.sh')
    shutil.copy2(ROOT / 'tools/playback-report.sh', usb / 'yamusic-playback-report.sh')
    zip_path = dest / 'yamusic-mgu-usb.zip'
    with zipfile.ZipFile(zip_path, 'w', compression=zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for path in sorted(usb.rglob('*')):
            if path.is_file():
                info = zipfile.ZipInfo(str(path.relative_to(usb)), (2026, 11, 24, 0, 0, 0))
                info.compress_type = zipfile.ZIP_DEFLATED
                z.writestr(info, path.read_bytes())
    print(json.dumps({'zip': str(zip_path), 'bytes': zip_path.stat().st_size, 'sha256': digest(zip_path)}, indent=2))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--reuse-native-from', type=Path, help='Use verified unchanged native bytes from an existing service artifact')
    main(parser.parse_args())
