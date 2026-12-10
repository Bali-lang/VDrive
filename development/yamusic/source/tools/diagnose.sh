#!/bin/sh
# Read-only MGU snapshot and bounded steering-wheel recording.
set -eu
ym_diag_python=/var/opt/mgu-python/current/bin/python3
if [ ! -x "$ym_diag_python" ]; then ym_diag_python=python3; fi
exec "$ym_diag_python" -I - "$@" <<'PY'
import datetime, hashlib, json, os, pathlib, re, subprocess, sys, threading

destination = pathlib.Path(sys.argv[1] if len(sys.argv) > 1 else '/tmp/yamusic-mgu-report.txt')
report = {'date': datetime.datetime.utcnow().isoformat()+'Z', 'readOnly': True}
service = pathlib.Path('/var/opt/maga-yamusic-d/current')

def command(args):
    try:
        p = subprocess.run(args, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, timeout=5)
        return p.stdout.decode('utf-8', 'replace')[:16000]
    except Exception as e:
        return type(e).__name__

for name in ['maga-yamusic-d.service', 'hmi.service', 'cluster-render.service', 'mgu-render.service',
             'yamusic-wheel-gate-guard.service', 'yamusic-wheel-gate-check.service']:
    report[name] = command(['systemctl', '--no-pager', 'show', name, '-p', 'ActiveState', '-p', 'SubState', '-p', 'MainPID'])
try:
    report['musicVersion'] = json.loads((service/'component.json').read_text()).get('version')
except Exception:
    try:
        text = (service/'daemon.js').read_text()
        match = re.search(r"VERSION\s*=\s*['\"]([^'\"]+)", text)
        report['musicVersion'] = match.group(1) if match else 'unknown'
    except Exception as e:
        report['musicVersion'] = type(e).__name__
pid = re.search(r'^MainPID=(\d+)', report['hmi.service'], re.M)
if pid:
    try:
        maps = pathlib.Path('/proc/'+pid.group(1)+'/maps').read_text()
        report['hmiModules'] = list(dict.fromkeys(line.split()[-1] for line in maps.splitlines()
                                if any(x in line for x in ['yamusic-wheel-gate','mgu-inputgate','someip','CommonAPI'])))[:64]
    except Exception as e:
        report['hmiModules'] = type(e).__name__
lease = pathlib.Path('/run/maga-yamusic-d/wheel-gate')
try:
    st = lease.stat()
    report['wheelLease'] = {'bytes':st.st_size, 'uid':st.st_uid, 'mode':oct(st.st_mode & 0o777),
                            'modified':st.st_mtime, 'header':lease.read_bytes()[:20].hex()}
except Exception as e:
    report['wheelLease'] = type(e).__name__
try:
    state = json.loads(pathlib.Path('/var/opt/maga-yamusic-d/state/wheel-gate-boot.json').read_text())
    report['wheelGuardState'] = {k:state.get(k) for k in ['strikes','failed']}
except Exception as e:
    report['wheelGuardState'] = type(e).__name__
report['wheelGuardLog'] = command(['journalctl','--no-pager','-u','yamusic-wheel-gate-guard.service',
                                  '-u','yamusic-wheel-gate-check.service','-n','30','-o','cat'])
for file in ['/dev/shm/cluster-render/render.sock', '/run/maga-yamusic-d/ctl.sock']:
    try:
        st = os.stat(file)
        report[file] = {'exists':True, 'uid':st.st_uid, 'mode':oct(st.st_mode & 0o777)}
    except Exception as e:
        report[file] = type(e).__name__
catalogue = pathlib.Path('/etc/oap/someip/someip-interfaces.json')
try:
    raw = catalogue.read_bytes(); db = json.loads(raw)
    names = ['SteeringWheelPushButton','CenterStack','MediaPlayer','DynamicMediaPlayer',
             'OnlineEntertainmentApp','HmiMediaState','MediaSource']
    interfaces = db.get('interfaces', {})
    def metadata_writer(entry):
        return any(f.get('setter') and re.search(r'metadata|coverart|currentitem|nowplaying|tracklist', name, re.I)
                   for name,f in entry.get('fields', {}).items()) or any(
                   re.search(r'^(set|update|publish|notify).*(metadata|coverart|nowplaying|tracklist)', name, re.I)
                   for name in entry.get('methods', {}))
    selected = {name:value for name,value in interfaces.items()
                if name.rsplit('.',1)[-1] in names or metadata_writer(value)}
    report['catalogue'] = {'sha256':hashlib.sha256(raw).hexdigest(), 'rootKeys':list(db), 'interfaces':selected}
    report['catalogue']['mediaInterfaceIndex'] = {
        name:{'serviceId':entry.get('serviceId'), 'methods':list(entry.get('methods', {})),
              'writableFields':[k for k,v in entry.get('fields', {}).items() if v.get('setter')]}
        for name,entry in interfaces.items()
        if '.entertainment.' in name or re.search(r'media|nowplaying', name, re.I)}
    references = set()
    def scan(value):
        if isinstance(value, str): references.add(value)
        elif isinstance(value, dict):
            for k,v in value.items(): references.add(str(k));scan(v)
        elif isinstance(value, list):
            for v in value: scan(v)
    scan(selected)
    for section in ['datatypes','dataTypes','types','typeDefinitions']:
        table = db.get(section)
        if not isinstance(table, dict): continue
        found = {}
        for attempt in range(8):
            additions = {k:v for k,v in table.items() if k not in found and (k in references or k.rsplit('.',1)[-1] in references)}
            if not additions: break
            found.update(additions);scan(additions)
        if found: report['catalogue'][section] = found
except Exception as e:
    report['catalogue'] = type(e).__name__
logs = command(['journalctl','--no-pager','-u','maga-yamusic-d.service','-n','180','-o','cat'])
report['musicLog'] = re.sub(r'https?://\S+', '[url]', logs)
os.umask(0o077)
with destination.open('w', encoding='utf-8') as output:
    json.dump(report, output, ensure_ascii=False, indent=2)
    output.write('\n\nSTEERING-WHEEL EVENTS\n')
    # New releases also observe native media getters and renderer readiness.
    # Fall back to the legacy rotary probe when run against an older service.
    probe = service/'diagnose_media.js'
    if not probe.is_file(): probe = service/'wheel_probe.js'
    if probe.is_file():
        print('Включите музыку в Я.Музыке. Сейчас начнётся запись колёсика.', flush=True)
        print('За время записи поверните правое колёсико в обе стороны и нажмите его 2 раза.', flush=True)
        child = subprocess.Popen(['/usr/bin/node', str(probe)], stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        timer = threading.Timer(48, child.kill);timer.start()
        try:
            size = 0
            for line in child.stdout:
                text = re.sub(r'https?://\S+', '[url]', line.decode('utf-8','replace'))
                size += len(text)
                if size > 500000: child.kill();break
                output.write(text);output.flush();print(text,end='',flush=True)
            child.wait()
        finally:
            timer.cancel()
    else:
        output.write('wheel_probe.js unavailable\n')
print('Готово. Отчёт: '+str(destination), flush=True)
PY
