#!/bin/sh
# Read-only snapshot of structured playback and GUI diagnostics.
set -eu
exec /usr/bin/node /var/opt/maga-yamusic-d/current/playback_report.js "${1:-/tmp/yadrive-playback-report.json}"
