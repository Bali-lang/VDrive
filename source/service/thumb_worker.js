'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Runs as the network uid. JPEG decoding never runs in the root daemon.
const fs = require('fs');
const path = require('path');
const cp = require('child_process');
const thumb = require('./thumb');
const configFile = process.argv[2], libraryFile = process.argv[3], id = process.argv[4];
try {
    if (!/^[A-Za-z0-9_-]{11}$/.test(id || '')) throw new Error('Invalid reference');
    const config = JSON.parse(fs.readFileSync(configFile, 'utf8'));
    const item = JSON.parse(fs.readFileSync(libraryFile, 'utf8'))[id];
    if (!item || !item.thumbnail) throw new Error('No thumbnail');
    const child = cp.spawn('/var/opt/mgu-python/current/bin/python3', ['-I', path.join(__dirname, 'backend.py')], { stdio: ['pipe', 'pipe', 'ignore'], env: {} });
    let text = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), 9000);
    child.stdout.on('data', part => { text += part; if (text.length > 800000) child.kill('SIGKILL'); });
    child.on('error', () => { clearTimeout(timer); process.exit(1); });
    child.on('close', () => {
        clearTimeout(timer);
        try {
            const result = JSON.parse(text);
            if (!result.ok) throw new Error('Thumbnail unavailable');
            process.stdout.write(thumb.thumbRgba(Buffer.from(result.result, 'base64')));
        } catch (e) { process.exitCode = 1; }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify({ method: 'thumbnail', url: item.thumbnail, settings: config }));
} catch (e) { process.exitCode = 1; }
