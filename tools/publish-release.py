#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-3.0-or-later
"""Publish immutable version assets, then a private GitHub MGU Store catalog."""
import argparse
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from urllib.parse import urlsplit, unquote

ROOT = Path(__file__).resolve().parents[1]


def sha(data):
    return hashlib.sha256(data).hexdigest()


def semver(value):
    if not isinstance(value, str) or not re.fullmatch(r'\d+\.\d+\.\d+', value):
        raise ValueError('Invalid catalog version')
    return tuple(map(int, value.split('.')))


def artifact_url(asset, repository, private):
    if private:
        expected = 'https://api.github.com/repos/' + repository + '/releases/assets/' + str(asset['id'])
        if asset.get('url', '').lower() != expected.lower():
            raise ValueError('Unexpected asset API URL')
        return asset['url']
    value = asset.get('browser_download_url', '')
    u = urlsplit(value)
    prefix = '/' + repository.lower() + '/releases/download/'
    if (u.scheme != 'https' or u.hostname != 'github.com' or u.username or u.password
            or u.query or u.fragment or not unquote(u.path).lower().startswith(prefix)
            or unquote(u.path).split('/')[-1] != asset['name']):
        raise ValueError('Unexpected public asset download URL')
    return value


def merge_catalog(previous, candidate):
    """Reject downgrades or changed bytes for an existing semantic version."""
    if previous.get('schema') not in (1, 2) or candidate.get('schema') != 2:
        raise ValueError('Unsupported catalog schema')
    previous_rows = previous.get('components')
    if not isinstance(previous_rows, list):
        raise ValueError('Unreadable existing catalog')
    rows = {}
    for row in previous_rows:
        if not isinstance(row, dict) or row.get('id') in rows or not row.get('id'):
            raise ValueError('Invalid existing catalog component')
        semver(row.get('version'))
        if not isinstance(row.get('artifact'), dict):
            raise ValueError('Existing catalog lacks artifact identity')
        a = row['artifact']
        if not isinstance(a.get('size'), int) or a['size'] <= 0 or not re.fullmatch(r'[a-f0-9]{64}', a.get('sha256', '')):
            raise ValueError('Existing catalog lacks artifact integrity')
        rows[row['id']] = copy.deepcopy(row)
    for row in candidate['components']:
        old = rows.get(row['id'])
        if old:
            if semver(row['version']) < semver(old['version']):
                raise ValueError('Refusing catalog downgrade: ' + row['id'])
            if semver(row['version']) == semver(old['version']):
                for key in ('name', 'size', 'sha256'):
                    if row['artifact'].get(key) != old['artifact'].get(key):
                        raise ValueError('Same version has different bytes: ' + row['id'])
        rows[row['id']] = copy.deepcopy(row)
    result = copy.deepcopy(candidate)
    result['components'] = list(rows.values())
    return result


def verify_local_manifest(out, manifest):
    for name, meta in manifest['assets'].items():
        if Path(name).name != name:
            raise ValueError('Unsafe asset name')
        p = out / name
        if p.is_symlink() or not p.is_file():
            raise ValueError('Missing release asset: ' + name)
        data = p.read_bytes()
        if len(data) != meta['size'] or sha(data) != meta['sha256']:
            raise ValueError('Asset changed after build: ' + name)
    for name, key in [('catalog.base.json', 'catalogBaseSha256'),
                      ('release-notes.txt', 'releaseNotesSha256'),
                      (manifest['icon'], 'iconSha256')]:
        if Path(name).name != name or (out / name).is_symlink() or sha((out / name).read_bytes()) != manifest[key]:
            raise ValueError('Publication metadata changed after build: ' + name)
    if sha((ROOT / 'release.json').read_bytes()) != manifest['releaseConfigSha256']:
        raise ValueError('Release configuration changed after build')
    cfg = json.loads((ROOT / 'release.json').read_text())
    source = ROOT / cfg['sourceDirectory']
    files = {}
    if not source.is_dir():
        raise ValueError('Source snapshot is missing')
    for p in sorted(source.rglob('*')):
        if p.is_symlink():
            raise ValueError('Symlink in source snapshot')
        if p.is_file() and '__pycache__' not in p.parts and p.suffix != '.pyc':
            files[p.relative_to(source).as_posix()] = {'sha256': sha(p.read_bytes()),
                'mode': '0755' if p.stat().st_mode & 0o111 else '0644'}
    digest = sha(json.dumps(files, sort_keys=True, separators=(',', ':')).encode())
    if len(files) != cfg['sourceFileCount'] or digest != cfg['sourceInventorySha256']:
        raise ValueError('Source snapshot changed since the reviewed build')


class Github:
    def __init__(self, repo):
        if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*/[A-Za-z0-9][A-Za-z0-9_.-]*', repo):
            raise ValueError('Use OWNER/REPO, not a URL or credential')
        self.repo = repo
        self.prefix = 'repos/' + repo

    def run(self, *args, data=None, missing=False):
        env = dict(os.environ, GH_PROMPT_DISABLED='1', GH_PAGER='cat', GH_HOST='github.com')
        p = subprocess.run(['gh', *args], input=data, capture_output=True, env=env)
        if p.returncode:
            if missing and b'HTTP 404' in p.stderr:
                return None
            # Do not relay server text or authentication diagnostics to public logs.
            status = re.search(rb'HTTP (\d{3})', p.stderr)
            detail = 'HTTP ' + status.group(1).decode() if status else 'exit ' + str(p.returncode)
            raise ValueError('GitHub ' + args[0] + ' operation failed (' + detail + ')')
        return p.stdout

    def api(self, path, method='GET', body=None, missing=False):
        args = ['api', '--hostname', 'github.com', self.prefix + '/' + path,
                '--method', method, '-H', 'Accept: application/vnd.github+json']
        if body is not None:
            args += ['--input', '-']
        data = self.run(*args, data=json.dumps(body).encode() if body is not None else None, missing=missing)
        return json.loads(data) if data else None

    def metadata(self):
        data = self.run('api', '--hostname', 'github.com', self.prefix)
        return json.loads(data)

    def release(self, tag):
        published = self.api('releases/tags/' + tag, missing=True)
        if published is not None:
            return published
        # GitHub's by-tag endpoint excludes drafts, even for the owner.
        # The authenticated list endpoint includes them and allows upload retries.
        for page in range(1, 101):
            rows = self.api('releases?per_page=100&page=' + str(page))
            matches = [r for r in rows if r.get('tag_name') == tag]
            if len(matches) > 1:
                raise ValueError('Multiple releases use the same tag; review before publication')
            if matches:
                return matches[0]
            if len(rows) < 100:
                return None
        raise ValueError('Release lookup exceeds the pagination limit')

    def asset_bytes(self, asset):
        return self.run('api', '--hostname', 'github.com', self.prefix + '/releases/assets/' + str(asset['id']),
                        '-H', 'Accept: application/octet-stream')

    def check_asset(self, asset, meta):
        if asset['size'] != meta['size']:
            raise ValueError('Existing asset size differs: ' + asset['name'])
        digest = asset.get('digest')
        if digest and digest.startswith('sha256:'):
            actual = digest[7:]
        else:
            actual = sha(self.asset_bytes(asset))
        if actual != meta['sha256']:
            raise ValueError('Existing asset bytes differ: ' + asset['name'])

    def ensure_asset(self, tag, file, meta, release):
        asset = next((a for a in release['assets'] if a['name'] == file.name), None)
        if asset:
            self.check_asset(asset, meta)
            return asset
        self.run('release', 'upload', tag, str(file), '--repo', self.repo)
        refreshed = self.release(tag)
        asset = next(a for a in refreshed['assets'] if a['name'] == file.name)
        self.check_asset(asset, meta)
        release['assets'] = refreshed['assets']
        return asset


def git(*args):
    p = subprocess.run(['git', *args], cwd=ROOT, capture_output=True, text=True)
    if p.returncode:
        raise ValueError('Git preflight failed')
    return p.stdout.strip()


def publish(repository, out):
    manifest = json.loads((out / 'manifest.json').read_text())
    verify_local_manifest(out, manifest)
    if git('status', '--porcelain'):
        raise ValueError('Commit the reviewed repository before publication')
    commit = git('rev-parse', 'HEAD')
    if not re.fullmatch(r'[a-f0-9]{40}', commit):
        raise ValueError('Invalid source commit')
    gh = Github(repository)
    repo = gh.metadata()
    cfg = json.loads((ROOT / 'release.json').read_text())
    policy = cfg.get('publication', {})
    expected_repository = policy.get('repository', repository)
    visibility = policy.get('visibility', 'private')
    if expected_repository.lower() != repository.lower():
        raise ValueError('Release belongs to another repository')
    if visibility not in ('private', 'public') or repo.get('private') != (visibility == 'private'):
        raise ValueError('Publication requires a ' + visibility.capitalize() + ' repository')
    # This field describes classic Git push access. For the Actions installation
    # token it can be false despite Contents:write (observed in the runner log).
    # For that repository's own workflow, let the GitHub release API enforce its
    # actual Contents permission; no token or repository permissions are changed.
    own_actions = (os.environ.get('GITHUB_ACTIONS') == 'true'
        and os.environ.get('GITHUB_REPOSITORY', '').lower() == repository.lower())
    if (not own_actions and isinstance(repo.get('permissions'), dict)
            and repo['permissions'].get('push') is False):
        raise ValueError('Repository write access required')
    gh.api('commits/' + commit)  # Fail before any writes if HEAD is not on GitHub.
    catalog = json.loads((out / 'catalog.base.json').read_text())
    catalog['commit'] = commit
    existing_catalog = gh.release('catalog')
    previous = {'schema': 2, 'components': []}
    if existing_catalog:
        if existing_catalog.get('immutable'):
            raise ValueError('The catalog release must remain mutable')
        entry = next((a for a in existing_catalog['assets'] if a['name'] == 'catalog.json'), None)
        if entry:
            previous = json.loads(gh.asset_bytes(entry))
            if previous.get('commit'):
                git('merge-base', '--is-ancestor', previous['commit'], commit)
        elif not existing_catalog.get('draft'):
            raise ValueError('Published catalog is missing catalog.json; review before replacing it')
    # Validate all proposed versions before creating releases or uploading anything.
    merge_catalog(previous, catalog)
    tag = 'v' + manifest['version']
    version_release = gh.release(tag)
    if version_release:
        retarget = False
        if version_release.get('draft'):
            old_commit = version_release.get('target_commitish')
            if old_commit != commit:
                if not re.fullmatch(r'[a-f0-9]{40}', old_commit or ''):
                    raise ValueError('Draft release has an unexpected source reference')
                for directory in ('source', 'release-inputs'):
                    if git('rev-parse', old_commit + ':' + directory) != git('rev-parse', commit + ':' + directory):
                        raise ValueError('Draft release source differs from the prepared packages')
                retarget = True
        else:
            remote = gh.api('commits/' + tag)
            if remote.get('sha') != commit:
                for directory in ('source', 'release-inputs'):
                    if git('rev-parse', remote['sha'] + ':' + directory) != git('rev-parse', commit + ':' + directory):
                        raise ValueError('Existing release tag contains different player sources')
        for asset in version_release['assets']:
            if asset['name'] in manifest['assets']:
                gh.check_asset(asset, manifest['assets'][asset['name']])
        if retarget:
            gh.api('releases/' + str(version_release['id']), 'PATCH',
                   {'target_commitish': commit, 'tag_name': tag})
    else:
        version_release = gh.api('releases', 'POST', {
            'tag_name': tag, 'target_commitish': commit,
            'name': 'VDrive ' + manifest['version'],
            'body': (out / 'release-notes.txt').read_text(), 'draft': True,
            'prerelease': False, 'make_latest': 'false'})
    uploaded = {}
    for name, meta in manifest['assets'].items():
        uploaded[name] = gh.ensure_asset(tag, out / name, meta, version_release)
    if version_release.get('draft'):
        gh.api('releases/' + str(version_release['id']), 'PATCH',
               {'draft': False, 'make_latest': 'true', 'tag_name': tag})
    if visibility == 'public':
        # Draft assets can have temporary untagged URLs until the release is published.
        published = gh.release(tag)
        uploaded = {asset['name']: asset for asset in published['assets']}
    for row in catalog['components']:
        asset = uploaded[row['artifact']['name']]
        row['artifact']['url'] = artifact_url(asset, repository, repo['private'])
    catalog = merge_catalog(previous, catalog)
    catalog_release = existing_catalog or gh.api('releases', 'POST', {
        'tag_name': 'catalog', 'target_commitish': commit, 'name': 'MGU Store catalog',
        'body': 'VDrive update source for MGU Store. Unofficial; independent of VK and BMW.',
        'draft': True, 'make_latest': 'false'})
    icon = out / manifest['icon']
    gh.ensure_asset('catalog', icon, {'size': icon.stat().st_size, 'sha256': sha(icon.read_bytes())}, catalog_release)
    final = out / 'catalog.json'
    final.write_text(json.dumps(catalog, ensure_ascii=False, indent=2) + '\n')
    old = next((a for a in catalog_release['assets'] if a['name'] == 'catalog.json'), None)
    if old and gh.asset_bytes(old) == final.read_bytes():
        pass
    else:
        gh.run('release', 'upload', 'catalog', str(final), '--repo', repository, '--clobber')
    if catalog_release.get('draft'):
        gh.api('releases/' + str(catalog_release['id']), 'PATCH',
               {'draft': False, 'make_latest': 'false', 'tag_name': 'catalog'})
    latest = gh.release('catalog')
    final_asset = next(a for a in latest['assets'] if a['name'] == 'catalog.json')
    if gh.asset_bytes(final_asset) != final.read_bytes():
        raise ValueError('Published catalog readback differs')
    print('Published VDrive release and verified the MGU Store catalog (' + visibility + ').')


if __name__ == '__main__':
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--repository', required=True)
    p.add_argument('--publish', action='store_true')
    p.add_argument('--prepared', action='store_true')
    args = p.parse_args()
    try:
        if not args.prepared:
            subprocess.run([sys.executable, str(ROOT / 'tools/build-release.py')], check=True)
        if args.publish:
            publish(args.repository, ROOT / 'dist')
        else:
            print('Dry run only; no GitHub changes made.')
    except (ValueError, OSError, subprocess.CalledProcessError) as e:
        raise SystemExit(str(e))
