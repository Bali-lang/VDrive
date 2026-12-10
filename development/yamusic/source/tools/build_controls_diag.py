#!/usr/bin/env python3
"""Build a temporary Node 8 diagnostic overlay for the released 0.2.4 service."""
import argparse
import gzip
import hashlib
import io
import json
from pathlib import Path
import tarfile

ROOT = Path(__file__).resolve().parents[1]
BASELINE = {
    'daemon.js': 'a0532e0d987d3ff37e6e9027f6ff858719608b2860db36134bea3c48d8ede284',
    'media_buttons.js': '6049fddcf703607e961c78961bebd45c5e5d8a58b617811180ea41c7bf40291b',
    'audio.js': '630a6e7bc40243981fffdbd64ba3cf1e6980921d10edac799250e878ec887f10',
    'player.js': 'ada620a331a34f77ea7074c4bb0a1a485d0fc63cec71d5368c82bad097227659',
}

LAUNCHER = r'''#!/usr/bin/node
'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Only this process uses the overlay. Installed release files stay intact.
const fs=require('fs'),path=require('path'),crypto=require('crypto'),vm=require('vm'),Module=require('module');
const expected=__EXPECTED_JSON__;
const overlays=__OVERLAYS_JSON__;
function verify(root){
 Object.keys(expected).forEach(name=>{
  const digest=crypto.createHash('sha256').update(fs.readFileSync(path.join(root,name))).digest('hex');
  if(digest!==expected[name])throw new Error('Installed '+name+' does not match release 0.2.4; diagnostic not started');
 });
 Object.keys(overlays).forEach(name=>{new vm.Script(overlays[name],{filename:name});});
}
function overlay(root,name){
 const filename=require.resolve(path.join(root,name)),injected=new Module(filename,module);
 injected.filename=filename;injected.paths=Module._nodeModulePaths(root);
 require.cache[filename]=injected;
 try{injected._compile(overlays[name],filename);injected.loaded=true;}
 catch(error){delete require.cache[filename];throw error;}
 return injected.exports;
}
try{
 const check=process.argv[2]==='--check';
 if(!check && process.argv.length>2)throw new Error('Usage: controls_diag.js [--check [release-directory]]');
 const root=fs.realpathSync(check && process.argv[3] || '/var/opt/maga-yamusic-d/current');
 verify(root);
 const buttonsModule=overlay(root,'media_buttons.js'),daemonModule=overlay(root,'daemon.js');
 if(typeof buttonsModule.MediaButtons!=='function' || typeof daemonModule.create!=='function')throw new Error('Overlay modules unavailable');
 if(check){console.log('PASS: release 0.2.4 hashes and overlay modules; no daemon or SOME/IP proxy started');}
 else{
  const log=message=>console.log(new Date().toISOString()+' '+message);
  const app=daemonModule.create({log});
  log('controls diagnostic: temporary overlay active; installed release files unchanged');
  const report=setInterval(()=>{
   const player=app.player,audio=player.audio,buttons=audio.mediaButtons;
   if(buttons)log('controls diagnostic: state='+player.state+' generation='+player.gen+
    ' connection='+audio.connId+' events='+buttons.received+
    ' forwarding='+(buttons.active && buttons.active.enabled?'verified':'inactive'));
  },10000);
  report.unref();
  app.start().catch(error=>{
   console.error(error.stack||error.message);clearInterval(report);
   app.close().then(()=>process.exit(1),()=>process.exit(1));
  });
  ['SIGTERM','SIGINT'].forEach(signal=>process.on(signal,()=>{
   clearInterval(report);app.close().then(()=>process.exit(0),error=>{console.error(error.stack||error.message);process.exit(1);});
  }));
 }
}catch(error){console.error('controls diagnostic: '+String(error.message||error));process.exitCode=1;}
'''

ENABLE = '''#!/bin/sh
set -eu
ym_diag_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
ym_diag_file=$ym_diag_dir/controls_diag.js
/usr/bin/node "$ym_diag_file" --check
ym_unit_dir=/run/systemd/system/maga-yamusic-d.service.d
mkdir -p "$ym_unit_dir"
cat > "$ym_unit_dir/zzzz-yamusic-controls-diag.conf" <<EOF
[Service]
ExecStart=
ExecStart=/usr/bin/node --max-http-header-size=65536 "$ym_diag_file"
StandardOutput=journal
StandardError=journal
EOF
systemctl daemon-reload
systemctl --no-pager show maga-yamusic-d.service -p StandardOutput -p StandardError -p ExecStart
systemctl --no-pager show maga-yamusic-d.service -p StandardOutput |
  grep -q '^StandardOutput=journal$'
if systemctl restart maga-yamusic-d.service; then
  systemctl --no-pager show maga-yamusic-d.service -p ActiveState -p SubState -p MainPID
else
  systemctl --no-pager status maga-yamusic-d.service -l
  exit 1
fi
'''

README = '''Временная диагностика управления Я.Музыкой MGU 0.2.4

Проверяет хеши установленной службы перед запуском. Не меняет её файлы.
Два модуля заменяются только в памяти процесса действующей службы:
- media_buttons.js: обратное чтение forwarding, сравнение наборов независимо
  от порядка, первые 40 входящих событий до фильтрации, счётчик всех событий;
- daemon.js: прекращает приём клиентов перед освобождением звука, чтобы
  переподключение UI не задерживало остановку; добавляет этапы остановки.
Каждые 10 секунд журнал показывает состояние, connection id и счётчик событий.
Обработчики колёсика и список перехватываемых кнопок остаются как в 0.2.4.
Здесь используются тот же процесс и тот же MediaPlayer proxy, который играет
музыку и настраивает forwarding. Отдельного наблюдателя MediaPlayer нет.

Скопируйте архив в /tmp на MGU и выполните:

sh -e <<'YM_DIAG'
ym_diag_dir=/var/opt/maga-yamusic-d/state/controls-diag
mkdir -p "$ym_diag_dir"
tar -xzf /tmp/yamusic-controls-diag-0.2.4.tgz -C "$ym_diag_dir"
sh "$ym_diag_dir/enable.sh"
YM_DIAG

Настройка /run действует до перезагрузки MGU. Перезапуск прервёт музыку.
После active/running откройте Я.Музыку, запустите средний трек очереди минимум
из трёх песен и дождитесь звука. Проверьте экранные next/previous, затем
правую/левую стрелки руля, затем next/previous панели. После успешного перехода
дожидайтесь возобновления звука перед следующей кнопкой. Подождите 10 секунд
и сохраните журнал без фильтра:

journalctl -u maga-yamusic-d.service -n 200 --no-pager -o cat

Ожидаемые записи: forwarding readback requested=... actual=...;
readback verified; media buttons: event ... button=... action=... raw=...;
controls diagnostic: ... events=... forwarding=verified.
events=0 при verified означает, что proxy владельца не получил событий:
этот результат не объясняет, где прошивка направляет физические кнопки.
Расхождение readback показывает, что ответ на запись не подтвердил нужный набор.

Для возврата к установленному коду без перезагрузки MGU:

rm -f /run/systemd/system/maga-yamusic-d.service.d/zzzz-yamusic-controls-diag.conf
systemctl daemon-reload
systemctl restart maga-yamusic-d.service

Соответствующие исходники и тесты изменений находятся в source/.
Исходники неизменённых зависимостей входят в установленный
maga-yamusic-d/current/corresponding-source.tgz.
'''


def build(destination):
    baseline = ROOT / 'dist/maga-yamusic-d@0.2.4.tgz'
    expected = {}
    with tarfile.open(baseline) as archive:
        for name in ('daemon.js', 'media_buttons.js', 'audio.js', 'player.js'):
            expected[name] = hashlib.sha256(archive.extractfile('files/' + name).read()).hexdigest()
    if expected != BASELINE:
        raise ValueError('dist/maga-yamusic-d@0.2.4.tgz differs from the published release; restore the original artifact')
    # This historical diagnostic targets 0.2.4. Keep its overlay on the tested
    # 0.2.5 implementation rather than importing dependencies from newer work.
    with tarfile.open(ROOT / 'dist/maga-yamusic-d@0.2.5.tgz') as archive:
        overlays = {name: archive.extractfile('files/' + name).read().decode()
                    for name in ('media_buttons.js', 'daemon.js')}
    launcher = LAUNCHER.replace('__EXPECTED_JSON__', json.dumps(expected)).replace(
        '__OVERLAYS_JSON__', json.dumps(overlays, ensure_ascii=True))
    entries = {'controls_diag.js': launcher.encode(), 'enable.sh': ENABLE.encode(),
               'README.txt': README.encode(), 'LICENSE': (ROOT / 'LICENSE').read_bytes()}
    for source in ('service/media_buttons.js', 'service/daemon.js', 'tests/test_media_buttons.js',
                   'tests/test_shutdown.js', 'tests/test_controls_runtime.js',
                   'tests/test_controls_diag.py', 'tools/build_controls_diag.py'):
        name = Path(source).name
        entries['source/' + source] = overlays[name].encode() if source.startswith('service/') and name in overlays else (ROOT / source).read_bytes()
    destination.parent.mkdir(parents=True, exist_ok=True)
    with destination.open('wb') as raw, gzip.GzipFile(fileobj=raw, mode='wb', filename='', mtime=0) as compressed:
        with tarfile.open(fileobj=compressed, mode='w', format=tarfile.PAX_FORMAT) as archive:
            for name, body in sorted(entries.items()):
                member = tarfile.TarInfo(name)
                member.size = len(body)
                member.mode = 0o755 if name == 'enable.sh' else 0o644
                member.mtime = 0
                archive.addfile(member, io.BytesIO(body))
    return expected


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--out', type=Path, default=ROOT.parent / 'exports/yamusic-controls-diag-0.2.4.tgz')
    args = parser.parse_args()
    expected = build(args.out)
    print(json.dumps({'artifact': str(args.out), 'bytes': args.out.stat().st_size,
                      'sha256': hashlib.sha256(args.out.read_bytes()).hexdigest(),
                      'baseline': expected}, ensure_ascii=False, indent=2))
