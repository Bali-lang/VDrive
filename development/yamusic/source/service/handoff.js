'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// The BMW media source is shared. Only an explicit Music play can take it.
const net = require('net');
function stopOtherPlayer(socketPath, current) {
    current = current || (() => true);
    if (!current()) return Promise.resolve(false);
    return new Promise((resolve, reject) => {
        let done = false, data = '';
        const socket = net.createConnection(socketPath);
        const timer = setTimeout(() => finish(new Error('Не удалось освободить звук другой плеер')), 5500);
        function finish(error, stopped) {
            if (done) return;
            done = true; clearTimeout(timer); socket.destroy();
            error ? reject(error) : resolve(!!stopped);
        }
        socket.setEncoding('utf8');
        socket.on('connect', () => { if (!current()) finish(null, false); else socket.write('{"cmd":"stop"}\n'); });
        socket.on('error', e => finish(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? null : e));
        socket.on('close', () => { if (!done) finish(new Error('другой плеер не подтвердил остановку')); });
        socket.on('data', part => {
            data += part;
            if (data.length > 65536) { finish(new Error('Некорректный ответ другой плеер')); return; }
            let at;
            while ((at = data.indexOf('\n')) >= 0) {
                const line = data.slice(0, at); data = data.slice(at + 1);
                try { const event = JSON.parse(line); if (event.ev === 'state' && event.state === 'idle') finish(null, true); }
                catch (e) { /* wait for a complete state */ }
            }
        });
    });
}
module.exports = { stopOtherPlayer: stopOtherPlayer };
