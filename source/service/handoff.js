'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// The BMW media source is shared. Only an explicit VK play can take it.
const net = require('net');
function stopOtherPlayer(socketPath, current = () => true) {
    return new Promise((resolve, reject) => {
        let done = false, data = '';
        const socket = net.createConnection(socketPath);
        const timer = setTimeout(() => finish(new Error('Не удалось освободить звук RideTube')), 5500);
        function finish(error, stopped) {
            if (done) return;
            done = true; clearTimeout(timer); socket.destroy();
            error ? reject(error) : resolve(!!stopped);
        }
        socket.setEncoding('utf8');
        socket.on('connect', () => current() ? socket.write('{"cmd":"stop"}\n') : finish(null, false));
        socket.on('error', e => finish(e.code === 'ENOENT' || e.code === 'ECONNREFUSED' ? null : e));
        socket.on('close', () => { if (!done) finish(new Error('RideTube не подтвердил остановку')); });
        socket.on('data', part => {
            data += part;
            if (data.length > 65536) { finish(new Error('Некорректный ответ RideTube')); return; }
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
