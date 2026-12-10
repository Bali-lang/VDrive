'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const net = require('net');
class Connection {
    constructor(log, event, diagnostic) { this.log = log; this.event = event; this.diagnostic=diagnostic;this.up = false; this.closed = false; }
    trace(fields,error){try{if(this.diagnostic)this.diagnostic('failure',fields,error);}catch(ignore){}}
    connect() {
        if (this.closed) return;
        const socket = this.socket = net.createConnection(process.env.MGU_YAMUSIC_SOCKET || '/run/maga-yamusic-d/ctl.sock');
        let buffer = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => { this.up = true; this.event({ ev: 'connected' }); });
        socket.on('data', data => {
            buffer += data;
            if (buffer.length > 2 * 1024 * 1024) { this.trace({reason:'socket',code:'RESPONSE',bytes:buffer.length});socket.destroy(); return; }
            let at;
            while ((at = buffer.indexOf('\n')) >= 0) {
                const line = buffer.slice(0, at); buffer = buffer.slice(at + 1);
                let message;
                try { message=JSON.parse(line); } catch (e) { this.trace({reason:'socket'},e);this.log.warn('Music: invalid JSON response');continue; }
                if(message && typeof message.ev==='string')try{this.event(message);}catch(error){this.trace({reason:'socket'},error);this.log.warn('Music event '+message.ev+' failed: '+String(error.message||'handler').slice(0,140));}
            }
        });
        socket.on('error', error => this.trace({reason:'socket'},error));
        socket.on('close', () => {
            this.up = false; this.event({ ev: 'disconnected' });
            if (!this.closed) this.timer = setTimeout(() => this.connect(), 2000);
        });
    }
    send(message) { if (!this.up) return false;const text=JSON.stringify(message)+'\n';
        if(text.length>512*1024)this.trace({reason:'socket',bytes:Buffer.byteLength(text)});
        this.socket.write(text); return true; }
    close() { this.closed = true; clearTimeout(this.timer); if (this.socket) this.socket.destroy(); }
}
module.exports = { Connection: Connection };
