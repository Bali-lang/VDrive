# SPDX-License-Identifier: GPL-3.0-or-later
"""No-network checks for private visibility, immutable versions and catalog ordering."""
import copy
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

TOOLS = Path(__file__).resolve().parents[1]


def load(name):
    spec = importlib.util.spec_from_file_location(name.replace('-', '_'), TOOLS / (name + '.py'))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


pub = load('publish-release')
build = load('build-release')
COMMIT = 'a' * 40


def component(version='1.1.1', content=b'package'):
    return {'id': 'maga_vkvideo', 'kind': 'app', 'version': version,
        'icon': 'icon.png', 'artifact': {'name': 'maga_vkvideo@' + version + '.tgz',
        'sha256': pub.sha(content), 'size': len(content), 'url': 'relative.tgz'}}


class FakeGithub:
    def __init__(self, repo, private=True, previous=None):
        self.repo = repo
        self.private = private
        self.releases = {}
        self.blobs = {}
        self.writes = []
        self.next_id = 1
        self.fail_name = None
        if previous:
            self.releases['catalog'] = {'id': 90, 'draft': False, 'assets': []}
            self.store('catalog', 'catalog.json', json.dumps(previous).encode())

    def metadata(self):
        return {'private': self.private, 'default_branch': 'main', 'permissions': {'push': True}}

    def release(self, tag):
        return self.releases.get(tag)

    def api(self, path, method='GET', body=None, missing=False):
        if method == 'GET' and path.startswith('commits/'):
            return {'sha': COMMIT}
        self.writes.append(('api', path, method))
        if path == 'releases' and method == 'POST':
            r = dict(body, id=100 + len(self.releases), assets=[])
            self.releases[body['tag_name']] = r
            return r
        if path.startswith('releases/') and method == 'PATCH':
            r = next(r for r in self.releases.values() if r['id'] == int(path.split('/')[1]))
            # Observed GitHub behavior: a target-only draft edit loses its tag.
            if r.get('draft') and 'target_commitish' in body and 'tag_name' not in body:
                old_tag = r['tag_name']
                r['tag_name'] = 'untagged-test'
                self.releases.pop(old_tag)
                self.releases[r['tag_name']] = r
            r.update(body)
            return r
        raise AssertionError(path)

    def store(self, tag, name, data):
        rows = self.releases[tag]['assets']
        rows[:] = [r for r in rows if r['name'] != name]
        aid = self.next_id
        self.next_id += 1
        a = {'id': aid, 'name': name, 'size': len(data), 'digest': 'sha256:' + pub.sha(data),
             'url': 'https://api.github.com/repos/' + self.repo + '/releases/assets/' + str(aid),
             'browser_download_url': 'https://github.com/' + self.repo + '/releases/download/' + tag + '/' + name}
        rows.append(a)
        self.blobs[aid] = data
        return a

    def asset_bytes(self, asset):
        return self.blobs[asset['id']]

    def check_asset(self, asset, meta):
        pub.Github.check_asset(self, asset, meta)

    def ensure_asset(self, tag, file, meta, release):
        old = next((a for a in release['assets'] if a['name'] == file.name), None)
        if old:
            self.check_asset(old, meta)
            return old
        if file.name == self.fail_name:
            raise ValueError('simulated interrupted upload')
        self.writes.append(('upload', tag, file.name))
        return self.store(tag, file.name, file.read_bytes())

    def run(self, *args, **kwargs):
        assert args[:3] == ('release', 'upload', 'catalog')
        f = Path(args[3])
        self.writes.append(('upload', 'catalog', f.name))
        self.store('catalog', f.name, f.read_bytes())


class PublicationTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        self.out = self.root / 'dist'
        self.out.mkdir()
        self.row = component()
        self.catalog = {'schema': 2, 'components': [self.row]}
        source = self.root / 'source'
        source.mkdir()
        (source / 'main.js').write_bytes(b'reviewed source')
        source_inventory = build.inventory(source)
        cfg = self.root / 'release.json'
        cfg.write_text(json.dumps({'sourceDirectory': 'source',
            'sourceFileCount': len(source_inventory), 'sourceInventorySha256':
            pub.sha(json.dumps(source_inventory, sort_keys=True, separators=(',', ':')).encode())}))
        files = {self.row['artifact']['name']: b'package', 'LICENSE': b'GPL text'}
        for name, data in files.items():
            (self.out / name).write_bytes(data)
        (self.out / 'catalog.base.json').write_text(json.dumps(self.catalog))
        (self.out / 'release-notes.txt').write_text('notes')
        (self.out / 'icon.png').write_bytes(b'PNG')
        self.manifest = {'version': '1.1.1', 'icon': 'icon.png',
            'assets': {n: {'size': len(d), 'sha256': pub.sha(d)} for n, d in files.items()},
            'catalogBaseSha256': pub.sha((self.out / 'catalog.base.json').read_bytes()),
            'releaseNotesSha256': pub.sha(b'notes'), 'iconSha256': pub.sha(b'PNG'), 'iconSize': 3,
            'releaseConfigSha256': pub.sha(cfg.read_bytes())}
        (self.out / 'manifest.json').write_text(json.dumps(self.manifest))
        self.gh = FakeGithub('owner/VDrive')
        self.root_patch = patch.object(pub, 'ROOT', self.root)
        self.root_patch.start()
        self.git_patch = patch.object(pub, 'git', side_effect=lambda *a: COMMIT if a[0] == 'rev-parse' else '')
        self.git_patch.start()
        self.gh_patch = patch.object(pub, 'Github', side_effect=lambda r: self.gh)
        self.original_gh = self.gh_patch.start()
        # The fake calls the real immutable-asset verifier without replacing it.
        self.gh.check_asset = lambda a, m: REAL_GITHUB.check_asset(self.gh, a, m)

    def tearDown(self):
        self.gh_patch.stop()
        self.git_patch.stop()
        self.root_patch.stop()
        self.tmp.cleanup()

    def test_private_repo_required_before_any_mutation(self):
        self.gh.private = False
        with self.assertRaisesRegex(ValueError, 'Private'):
            pub.publish('owner/VDrive', self.out)
        self.assertEqual(self.gh.writes, [])

    def test_actions_installation_token_can_omit_classic_user_permissions(self):
        with patch.object(self.gh, 'metadata', return_value={'private': True, 'default_branch': 'main'}):
            pub.publish('owner/VDrive', self.out)
        self.assertFalse(self.gh.releases['v1.1.1']['draft'])

    def test_explicit_repository_write_veto_prevents_mutation(self):
        with patch.object(self.gh, 'metadata', return_value={
                'private': True, 'default_branch': 'main', 'permissions': {'push': False}}):
            with self.assertRaisesRegex(ValueError, 'write access'):
                pub.publish('owner/VDrive', self.out)
        self.assertEqual(self.gh.writes, [])

    def test_own_actions_contents_permission_is_not_classic_git_push_role(self):
        with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'GITHUB_REPOSITORY': 'owner/VDrive'}):
            with patch.object(self.gh, 'metadata', return_value={
                    'private': True, 'default_branch': 'main', 'permissions': {'push': False}}):
                pub.publish('owner/VDrive', self.out)
        self.assertFalse(self.gh.releases['v1.1.1']['draft'])

    def test_actions_context_does_not_override_another_repository_veto(self):
        with patch.dict(os.environ, {'GITHUB_ACTIONS': 'true', 'GITHUB_REPOSITORY': 'owner/Other'}):
            with patch.object(self.gh, 'metadata', return_value={
                    'private': True, 'default_branch': 'main', 'permissions': {'push': False}}):
                with self.assertRaisesRegex(ValueError, 'write access'):
                    pub.publish('owner/VDrive', self.out)
        self.assertEqual(self.gh.writes, [])

    def set_policy(self, repository, visibility):
        p = self.root / 'release.json'
        cfg = json.loads(p.read_text())
        cfg['publication'] = {'repository': repository, 'visibility': visibility}
        p.write_text(json.dumps(cfg))
        self.manifest['releaseConfigSha256'] = pub.sha(p.read_bytes())
        (self.out / 'manifest.json').write_text(json.dumps(self.manifest))

    def test_public_release_uses_anonymous_browser_downloads(self):
        self.set_policy('owner/VDrive', 'public')
        self.gh.private = False
        pub.publish('owner/VDrive', self.out)
        catalog = json.loads((self.out / 'catalog.json').read_text())
        self.assertTrue(catalog['components'][0]['artifact']['url'].startswith(
            'https://github.com/owner/VDrive/releases/download/v1.1.1/'))

    def test_development_candidate_cannot_be_published_to_public_target(self):
        self.set_policy('owner/VDrive-dev', 'private')
        self.gh.private = False
        with self.assertRaisesRegex(ValueError, 'another repository'):
            pub.publish('owner/VDrive', self.out)
        self.assertEqual(self.gh.writes, [])

    def test_public_target_policy_refuses_private_destination(self):
        self.set_policy('owner/VDrive', 'public')
        with self.assertRaisesRegex(ValueError, 'Public'):
            pub.publish('owner/VDrive', self.out)
        self.assertEqual(self.gh.writes, [])

    def test_public_download_url_must_not_contain_a_token(self):
        asset = {'id': 1, 'name': 'a.tgz', 'browser_download_url':
            'https://github.com/owner/VDrive/releases/download/v1/a.tgz?token=secret'}
        with self.assertRaises(ValueError):
            pub.artifact_url(asset, 'owner/VDrive', False)

    def test_catalog_rejects_downgrade_before_any_mutation(self):
        previous = {'schema': 2, 'components': [component('1.2.0')]}
        self.gh.releases['catalog'] = {'id': 90, 'draft': False, 'assets': []}
        self.gh.store('catalog', 'catalog.json', json.dumps(previous).encode())
        with self.assertRaisesRegex(ValueError, 'downgrade'):
            pub.publish('owner/VDrive', self.out)
        self.assertEqual(self.gh.writes, [])

    def test_same_version_changed_bytes_rejected_before_any_mutation(self):
        old = {'schema': 2, 'components': [component(content=b'other package')]}
        self.gh.releases['catalog'] = {'id': 90, 'draft': False, 'assets': []}
        self.gh.store('catalog', 'catalog.json', json.dumps(old).encode())
        with self.assertRaisesRegex(ValueError, 'different bytes'):
            pub.publish('owner/VDrive', self.out)
        self.assertEqual(self.gh.writes, [])

    def test_modified_local_package_never_reaches_github(self):
        (self.out / self.row['artifact']['name']).write_bytes(b'changed')
        with self.assertRaisesRegex(ValueError, 'changed after build'):
            pub.publish('owner/VDrive', self.out)
        self.original_gh.assert_not_called()

    def test_modified_local_catalog_never_reaches_github(self):
        (self.out / 'catalog.base.json').write_text('{}')
        with self.assertRaisesRegex(ValueError, 'metadata changed'):
            pub.publish('owner/VDrive', self.out)
        self.original_gh.assert_not_called()

    def test_modified_source_cannot_publish_old_prepared_packages(self):
        (self.root / 'source/main.js').write_bytes(b'new unreviewed source')
        with self.assertRaisesRegex(ValueError, 'Source snapshot changed'):
            pub.publish('owner/VDrive', self.out)
        self.original_gh.assert_not_called()

    def test_full_publish_uploads_catalog_last_with_private_api_urls(self):
        pub.publish('owner/VDrive', self.out)
        uploads = [w for w in self.gh.writes if w[0] == 'upload']
        self.assertEqual(uploads[-1], ('upload', 'catalog', 'catalog.json'))
        self.assertIn(('upload', 'v1.1.1', self.row['artifact']['name']), uploads[:-1])
        result = json.loads((self.out / 'catalog.json').read_text())
        url = result['components'][0]['artifact']['url']
        self.assertRegex(url, r'^https://api\.github\.com/repos/owner/VDrive/releases/assets/\d+$')
        self.assertNotIn('token', url)
        self.assertFalse(self.gh.releases['v1.1.1']['draft'])
        self.assertFalse(self.gh.releases['catalog']['draft'])

    def test_interrupted_version_does_not_change_catalog_then_can_resume(self):
        self.gh.fail_name = 'LICENSE'
        with self.assertRaisesRegex(ValueError, 'interrupted'):
            pub.publish('owner/VDrive', self.out)
        self.assertNotIn('catalog', self.gh.releases)
        self.assertTrue(self.gh.releases['v1.1.1']['draft'])
        first_ids = [a['id'] for a in self.gh.releases['v1.1.1']['assets']]
        self.gh.fail_name = None
        pub.publish('owner/VDrive', self.out)
        self.assertEqual(first_ids, [a['id'] for a in self.gh.releases['v1.1.1']['assets']][:len(first_ids)])

    def test_idempotent_retry_keeps_all_asset_ids(self):
        pub.publish('owner/VDrive', self.out)
        previous = copy.deepcopy(self.gh.releases)
        count = len(self.gh.writes)
        pub.publish('owner/VDrive', self.out)
        self.assertEqual(previous, self.gh.releases)
        self.assertEqual(count, len(self.gh.writes))

    def test_merge_preserves_unrelated_components_and_inputs(self):
        extra = component('2.0.0')
        extra['id'] = 'unrelated'
        old = {'schema': 2, 'components': [extra]}
        before = copy.deepcopy(old)
        result = pub.merge_catalog(old, self.catalog)
        self.assertEqual(old, before)
        self.assertEqual([r['id'] for r in result['components']], ['unrelated', 'maga_vkvideo'])

    def test_malformed_existing_catalog_is_not_overwritten(self):
        with self.assertRaises(ValueError):
            pub.merge_catalog({'schema': 2, 'components': [self.row, self.row]}, self.catalog)
        with self.assertRaises(ValueError):
            pub.merge_catalog({'schema': 2, 'components': [{}]}, self.catalog)

    def test_scan_rejects_credential_without_printing_secret(self):
        secret = 'github_' + 'pat_' + 'a' * 90
        (self.root / 'oops.txt').write_text(secret)
        with self.assertRaises(ValueError) as caught:
            build.scan_private_material(self.root)
        self.assertNotIn(secret, str(caught.exception))
        self.assertIn('oops.txt', str(caught.exception))

    def test_repository_argument_cannot_contain_credentials_or_url(self):
        for repo in ['https://github.com/owner/repo', 'owner/repo?token=x', '../bad', 'owner/repo/extra']:
            with self.assertRaises(ValueError):
                REAL_GITHUB(repo)

    def test_real_private_draft_is_found_when_by_tag_returns_404(self):
        gh = REAL_GITHUB('owner/VDrive')
        draft = {'id': 42, 'tag_name': 'v1.1.1', 'draft': True, 'assets': []}
        with patch.object(gh, 'api', side_effect=[None, [draft]]) as api:
            self.assertEqual(gh.release('v1.1.1'), draft)
        self.assertEqual(api.call_args_list[1].args[0], 'releases?per_page=100&page=1')

    def test_no_draft_means_missing_without_creating_anything(self):
        gh = REAL_GITHUB('owner/VDrive')
        with patch.object(gh, 'api', side_effect=[None, []]) as api:
            self.assertIsNone(gh.release('v1.1.1'))
        self.assertEqual(len(api.call_args_list), 2)

    def test_draft_retry_can_retarget_only_identical_player_sources(self):
        self.gh.releases['v1.1.1'] = {'id': 50, 'tag_name': 'v1.1.1', 'draft': True,
            'target_commitish': 'b' * 40, 'assets': []}
        pub.publish('owner/VDrive', self.out)
        self.assertEqual(self.gh.releases['v1.1.1']['target_commitish'], COMMIT)
        self.assertEqual(self.gh.releases['v1.1.1']['tag_name'], 'v1.1.1')

    def test_draft_with_different_player_source_is_not_retargeted(self):
        self.gh.releases['v1.1.1'] = {'id': 50, 'tag_name': 'v1.1.1', 'draft': True,
            'target_commitish': 'b' * 40, 'assets': []}
        def revision(*args):
            if args[0] == 'rev-parse' and args[1].endswith(':source'):
                return args[1][:40]
            return COMMIT if args[0] == 'rev-parse' else ''
        with patch.object(pub, 'git', side_effect=revision):
            with self.assertRaisesRegex(ValueError, 'Draft release source differs'):
                pub.publish('owner/VDrive', self.out)
        self.assertEqual(self.gh.writes, [])


REAL_GITHUB = pub.Github


if __name__ == '__main__':
    unittest.main()
