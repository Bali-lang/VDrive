"""Isolated real kit build: protect the Store's npm/native-widget boundary."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import struct
import sys
import tarfile
import tempfile
import unittest
import warnings

ROOT = Path(__file__).resolve().parents[1]
VERSION = json.loads((ROOT / 'apps/maga_yamusic/app.json').read_text())['version']


class NativePackage(unittest.TestCase):
    def test_widget_and_optional_volume_are_in_actual_npm_source_archive(self):
        sys.path.insert(0, str(ROOT / 'kit/tools'))
        spec = importlib.util.spec_from_file_location('yamusic_native_builder', ROOT / 'kit/tools/build.py')
        builder = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(builder)
        with tempfile.TemporaryDirectory(prefix='yamusic-native-build-') as folder:
            temporary = Path(folder)
            sdk = temporary / 'sdk'
            sdk.mkdir()
            (sdk / 'index.js').write_text('throw new Error("isolated build placeholder");\n')
            (sdk / 'package.json').write_text('{"name":"oap-sdk","version":"0.0.0"}')
            builder.SDK, builder.DIST = str(sdk), str(temporary / 'dist')
            localize = builder.localize_spec

            def release_version(manifest, language):
                result = localize(manifest, language)
                result['version'] = manifest['version']
                return result

            builder.localize_spec = release_version
            # The inherited kit uses short-lived open(...).write/json.dump
            # expressions; unittest enables their legacy ResourceWarnings.
            with warnings.catch_warnings(), contextlib.redirect_stdout(io.StringIO()):
                warnings.simplefilter('ignore', ResourceWarning)
                builder.build('maga_yamusic', language='ru')
            stage = temporary / 'dist/maga_yamusic'
            source = stage / 'source'
            self.assertEqual(json.loads((source / 'package.json').read_text())['version'], VERSION)
            iface = 'org.genivi.am.commandinterface.CommandControl'
            self.assertIn(iface, json.loads((stage / 'meta.json').read_text())['optional'])
            self.assertIn('de.bmw.infotainment.controlelements.SteeringWheelPushButton', json.loads((stage / 'meta.json').read_text())['optional'])
            self.assertIn('de.bmw.infotainment.controlelements.CenterStack', json.loads((stage / 'meta.json').read_text())['optional'])
            manifest = json.loads((source / 'manifest.json').read_text())
            self.assertEqual(manifest['proxies']['de.bmw.infotainment.controlelements.CenterStack']['attributes']['statusPushButtonSkip'], 's')
            self.assertIn('volumeChanged', (source / 'manifest.json').read_text())
            self.assertTrue((source / 'javascript/kit/canvas.js').is_file())
            app = json.loads((source / 'rhmiData/application.json').read_text())
            icon = source / 'rhmiData/variantGroups/Common/images' / app['application']['entryPoints'][0]['icon']
            self.assertEqual(struct.unpack('>II', icon.read_bytes()[16:24]), (140, 140))
            # MainApp::mergeVariants selects these arrays for *each* bundle,
            # including StartWidget. Merely shipping the folder is insufficient.
            for name in ('rhmiData', 'rhmiDataStartWidget'):
                bundle = source / name
                description = json.loads((bundle / 'application.json').read_text())['application']
                self.assertIsInstance(description.get('uiDescriptions'), list, name)
                self.assertIsInstance(description.get('variantGroups'), list, name)
                ui = next(v for v in description['uiDescriptions'] if 'ID7' in v.get('hmi', []))
                variant = next(v for v in description['variantGroups']
                               if 'ID7' in v.get('hmi', []) and 'BMW' in v.get('brands', []))
                self.assertTrue((bundle / ui['applicationFilePath']).is_file(), name)
                self.assertTrue((bundle / ui['uiDescriptionFilePath']).is_file(), name)
                self.assertTrue((bundle / variant['stringsPath'] / 'en_GB.json').is_file(), name)
                self.assertTrue((bundle / variant['resourcesPath']).is_dir(), name)
                self.assertTrue(any((bundle / variant['resourcesPath']).glob('*.png')), name)
            with tarfile.open(temporary / ('dist/maga_yamusic@' + VERSION + '.tgz')) as archive:
                names = archive.getnames()
                for member in ('package/rhmiDataStartWidget/application.json',
                               'package/javascript/widget.js', 'package/javascript/volume.js', 'package/javascript/wheel.js'):
                    self.assertIn(member, names)
                for name in ('rhmiData', 'rhmiDataStartWidget'):
                    bundle = json.loads(archive.extractfile('package/' + name + '/application.json').read())['application']
                    self.assertIsInstance(bundle.get('uiDescriptions'), list)
                    self.assertIsInstance(bundle.get('variantGroups'), list)


if __name__ == '__main__':
    unittest.main()
