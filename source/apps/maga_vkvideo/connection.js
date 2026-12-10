'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const net = require('net'),fs=require('fs'),path=require('path');
let faultSerial=0;
const scrub=value=>String(value || '').slice(0,3000)
    .replace(/\b(?:authorization|cookie|set-cookie)\s*:\s*[^\r\n]+/gi,'[credential header]')
    .replace(/(["']?(?:token|password|secret|cookie|authorization|auth[_-]?code|login|email)["']?\s*[:=]\s*)("(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|[^\r\n,;}]+)/gi,'$1[secret]')
    .replace(/\b(?:Basic|Bearer)\s+[A-Za-z0-9+/_=.-]+/gi,'[credential]')
    .replace(/\b(?:https?|file):\/\/[^\s"'<>]+/gi,'[url]')
    .replace(/\/(?:var|run|tmp|home|mnt|etc|usr|opt|dev)\/[^\s"'<>),:]*/g,'[path]');
class Connection {
    constructor(log, event, options) {
        this.log = log; this.event = event; this.up = false; this.closed = false; this.faults=[];this.sentFaults=new Set();
        this.faultFile=options && typeof options.dataDir==='string'?path.join(options.dataDir,'diagnostic-pending.json'):null;
        try{if(this.faultFile && fs.statSync(this.faultFile).size<20000){
            const pending=JSON.parse(fs.readFileSync(this.faultFile,'utf8'));
            if(Array.isArray(pending))this.faults=pending.filter(x=>x && /^UI_[A-Z_]+$/.test(x.code) && typeof x.clientRef==='string')
                .slice(-4).map(x=>({cmd:'diagnostic_client',code:x.code,message:scrub(x.message),clientRef:x.clientRef.slice(0,80)}));
        }}catch(e){}
    }
    saveFaults(){
        if(!this.faultFile)return;
        try{fs.writeFileSync(this.faultFile+'.tmp',JSON.stringify(this.faults),{mode:0o600});fs.renameSync(this.faultFile+'.tmp',this.faultFile);}catch(e){}
    }
    queueFault(packet){
        const message={cmd:'diagnostic_client',code:/^UI_[A-Z_]+$/.test(packet.code)?packet.code:'UI_HANDLER',
            clientRef:typeof packet.clientRef==='string'?packet.clientRef.slice(0,80):'ui-'+Date.now().toString(36)+'-'+(++faultSerial),message:scrub(packet.message)};
        this.faults=this.faults.filter(x=>x.clientRef!==message.clientRef).slice(-3).concat(message);this.saveFaults();this.flushFaults();return message.clientRef;
    }
    fault(code,error) {
        const message=scrub(error && error.message || error || code),key=code+' '+message;
        if(this.lastFault===key)return;
        this.lastFault=key;const clientRef=this.queueFault({code,message});
        try{this.event({ev:'client_error',code,clientRef});}catch(e){}
    }
    flushFaults() {
        if(!this.up)return;
        for(const message of this.faults)if(!this.sentFaults.has(message.clientRef) && this.send(message))this.sentFaults.add(message.clientRef);
    }
    connect() {
        if (this.closed) return;
        const socket = this.socket = net.createConnection(process.env.MGU_VK_SOCKET || '/run/maga-vkvideo-d/ctl.sock');
        let parts = [], pendingLength = 0;
        socket.setEncoding('utf8');
        socket.on('connect', () => { this.up = true;this.lastFault=null;this.socketError=null;this.sentFaults.clear();
            for(const fault of this.faults)this.event({ev:'client_error',code:fault.code,clientRef:fault.clientRef});
            this.event({ ev: 'connected' });this.flushFaults(); });
        socket.on('data', data => {
            if (pendingLength + data.length > 2 * 1024 * 1024) {this.fault('UI_HANDLER','Response exceeds buffer limit'); socket.destroy(); return; }
            let start = 0, at;
            while ((at = data.indexOf('\n', start)) >= 0) {
                let line = data.slice(start, at);
                if (parts.length) {
                    parts.push(line);
                    line = parts.join('');
                    parts = [];
                    pendingLength = 0;
                }
                start = at + 1;
                try { const message = JSON.parse(line); if (message && typeof message.ev === 'string') {
                    const ref=message.diagnostic && message.diagnostic.clientRef;
                    if(ref && message.diagnostic.persisted===true){
                        this.faults=this.faults.filter(x=>x.clientRef!==ref);this.sentFaults.delete(ref);this.saveFaults();
                    }
                    this.event(message);
                } }
                catch (e) { this.log.warn('VK: invalid response');this.fault('UI_HANDLER',e); }
            }
            if (start < data.length) {
                parts.push(data.slice(start));
                pendingLength += data.length - start;
            }
        });
        socket.on('error', e => {this.socketError=e && e.code;});
        socket.on('close', () => {
            const was=this.up;this.up = false; this.event({ ev: 'disconnected' });
            if(!this.closed && (was || this.socketError))this.fault('UI_CONNECTION',this.socketError || 'Service connection closed');
            if (!this.closed) this.timer = setTimeout(() => this.connect(), 2000);
        });
    }
    send(message) {
        if (!this.up) return false;
        try{this.socket.write(JSON.stringify(message) + '\n');return true;}
        catch(e){this.up=false;this.fault('UI_CONNECTION',e);return false;}
    }
    close() { this.closed = true; clearTimeout(this.timer); if (this.socket) this.socket.destroy(); }
}
module.exports = { Connection: Connection };
