#!/usr/bin/env python3
"""Print the complete SSH block; no downloads or archive transfer are needed."""
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def script():
    source = (ROOT / 'tools/center_stack_fix.js').read_text()
    source = '\n'.join(line for line in source.splitlines()
                       if line.strip() and not line.lstrip().startswith('//'))
    return '''sh -e <<'YM_FIX'
umask 077
ym_dir=/run/ymusic-center-stack-fix
mkdir -p "$ym_dir"
chmod 0700 "$ym_dir"
cat > "$ym_dir/launcher.js" <<'YM_JS'
''' + source + '''
YM_JS
/usr/bin/node "$ym_dir/launcher.js" --prepare
mkdir -p /run/systemd/system/maga-yamusic-d.service.d
cat > /run/systemd/system/maga-yamusic-d.service.d/zzzzz-yamusic-center-stack.conf <<'YM_UNIT'
[Service]
ExecStart=
ExecStart=/usr/bin/node --max-http-header-size=65536 /run/ymusic-center-stack-fix/launcher.js
StandardOutput=journal
StandardError=journal
YM_UNIT
systemctl daemon-reload
systemctl --no-pager show maga-yamusic-d.service -p ExecStart |
  grep -Fq /run/ymusic-center-stack-fix/launcher.js
systemctl --no-pager show maga-yamusic-d.service -p StandardOutput |
  grep -q '^StandardOutput=journal$'
if systemctl restart maga-yamusic-d.service; then
  systemctl --no-pager show maga-yamusic-d.service -p ActiveState -p SubState -p MainPID
else
  systemctl --no-pager status maga-yamusic-d.service -l
  exit 1
fi
YM_FIX
'''


if __name__ == '__main__':
    print(script(), end='')
