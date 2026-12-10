'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Structured diagnostics: no arbitrary messages, URLs, paths or account data.
const crypto=require('crypto');
const EVENTS=new Set(['start','action','view','link','player','stage','failure','fallback','lost','heartbeat','shutdown','fatal','unhandled','exit','client']);
const ENUM={
    state:['idle','loading','playing','paused','error','connected','disconnected'],
    mode:['home','player','search','collection','container','queue','downloads','settings','offlineSettings','profile'],
    command:['play','wave','pause','resume','toggle','seek','next','previous','queue_play','queue_add','stop','release_audio','hud_select','logout','quality','network','browse'],
    admission:['path_unavailable','path_unknown','path_present','state','clock','metadata','engine','route','getter'],
    stage:['admission','release','file','prepare','handoff','open','init','connect','playFile','confirm','route','identify','ready','native_error','backend'],
    method:['download','stream','flac_prepare','segment','wave','browse','tracks','profile','auth_refresh'],
    codec:['mp3','flac','wav'],quality:['nq','lossless'],
    cache:['ready','prepare','pending','persistent','offline','download'],
    reason:['mainapp','close','signal','process','socket','owner','native','render'],
    nativeError:('OK GENERAL_ERROR BAD_ARGUMENT NOT_SUPPORTED NOT_AVAILABLE DESTINATION_FULL NOT_BOOKMARKABLE NOT_ENOUGH_SIMILAR_MUSIC METADATA_PROVIDER_OUT_OF_DATE MAX_NUMBER_DOWNLOADS_REACHED NO_ERROR ITEM_UNPLAYABLE ITEM_CORRUPTED ITEM_CHANGE_DELAYED ITEM_NO_DATA NO_NETWORK DRM PLAYLIST_EMPTY ITEM_BUFFER_UNDERRUN').split(' ')
};
const NUMBERS=new Set(('gen index count elapsed total ms durationMs bytes rss heap external pid uptime conn source sink covers downloads clients queueDepth dropped exitCode delta frameMs versionMajor').split(' '));
const BOOLS=new Set(['visible','background','retain','opening','confirmed','pathKnown','connected','borrowed','available']);
const CODES=new Set(('ERROR BUSY AUDIO_BUSY AUDIO_HANDOFF AUDIO_UNCERTAIN AUDIO_LOCK AUDIO_TIMEOUT NATIVE_PLAY NATIVE_SEEK NATIVE_OWNERSHIP NATIVE_LOSSLESS NATIVE_FORMAT NATIVE_POSITION MEDIA NETWORK DNS STORAGE OFFLINE UNAVAILABLE QUEUE_EMPTY WAVE_EMPTY WAVE_EXPIRED AUTH_INVALID AUTH_REQUIRED PLUS_REQUIRED CANCELLED BAD_REQUEST TIMEOUT RESPONSE RUNTIME SPAWN ENOENT EACCES ENOSPC EPIPE ECONNRESET ETIMEDOUT').split(' '));
const FILES=new Set(('app.js main.js design_view.js design_layout.js view.js connection.js trace.js trace_watch.js memory.js hud.js wheel.js wheel_knurl.js display.js record.js canvas.js sheet.js mgu.js life.js entry.js player.js native_player.js native_audio.js audio.js audio_position.js am_route.js audio_ownership.js mga_audio.js offline.js warm_cache.js account.js bridge.js daemon.js volume_pause.js trace_sink.js').split(' '));
function clean(value){
    const result={};
    if(!value||typeof value!=='object')return result;
    Object.keys(value).forEach(key=>{
        const v=value[key];
        if(NUMBERS.has(key)&&typeof v==='number'&&Number.isFinite(v))result[key]=Math.max(-1,Math.min(1e12,Math.round(v)));
        else if(BOOLS.has(key)&&typeof v==='boolean')result[key]=v;
        else if(ENUM[key]&&ENUM[key].indexOf(v)>=0)result[key]=v;
        else if(key==='code')result.code=CODES.has(v)?v:'ERROR';
        else if(key==='track'&&typeof v==='string'&&/^[0-9]{1,24}$/.test(v))result.track=v;
        else if(key==='peerVersion'&&typeof v==='string'&&/^[0-9]{1,3}\.[0-9]{1,3}\.[0-9]{1,3}$/.test(v))result.peerVersion=v;
    });
    return result;
}
function errorInfo(error){
    if(!error)return {};
    const result={code:CODES.has(error.code)?error.code:'ERROR'},stack=typeof error.stack==='string'?error.stack.slice(0,12000):'';
    result.fingerprint=crypto.createHash('sha256').update(stack||String(error.name||'Error')).digest('hex').slice(0,16);
    if(typeof error.message==='string'&&error.message.indexOf('playFile: ')===0){const code=error.message.slice(10);if(ENUM.nativeError.indexOf(code)>=0)result.nativeError=code;}
    result.frames=[];
    stack.split('\n').slice(1,12).forEach(line=>{
        const m=/[/\\]([a-zA-Z0-9_.-]+):(\d{1,7}):(\d{1,5})\)?$/.exec(line.trim());
        if(m&&FILES.has(m[1]))result.frames.push(m[1]+':'+m[2]+':'+m[3]);
    });
    return result;
}
function memory(){
    const v=process.memoryUsage();return {rss:v.rss,heap:v.heapUsed,external:v.external,pid:process.pid,uptime:Math.round(process.uptime()*1000)};
}
function sanitizePacket(value){
    if(!value||value.schema!==1||!['gui','service'].includes(value.component)||
       !/^[0-9a-f]{16}$/.test(value.session||'')||!Array.isArray(value.events))return null;
    const packet={schema:1,component:value.component,version:/^[0-9]+\.[0-9]+\.[0-9]+$/.test(value.version||'')?value.version:'unknown',
        session:value.session,dropped:Math.max(0,Math.min(1e9,Number(value.dropped)||0)),events:[]};
    value.events.slice(-32).forEach(row=>{
        if(!row||!EVENTS.has(row.event)||!Number.isSafeInteger(row.n)||!Number.isSafeInteger(row.time))return;
        const event={n:row.n,time:row.time,event:row.event,data:clean(row.data)};
        if(row.error){
            event.error={code:CODES.has(row.error.code)?row.error.code:'ERROR'};
            if(/^[0-9a-f]{16}$/.test(row.error.fingerprint||''))event.error.fingerprint=row.error.fingerprint;
            if(Array.isArray(row.error.frames))event.error.frames=row.error.frames.filter(v=>typeof v==='string'&&FILES.has(v.split(':')[0])&&/^[a-zA-Z0-9_.-]+:[0-9]{1,7}:[0-9]{1,5}$/.test(v)).slice(0,10);
            if(ENUM.nativeError.includes(row.error.nativeError))event.error.nativeError=row.error.nativeError;
        }
        packet.events.push(event);
    });
    return packet;
}
class Trace{
    constructor(options){
        this.o=options||{};this.rows=[];this.dropped=0;this.seq=0;this.timer=null;this.busy=null;this.closed=false;
        this.session=crypto.randomBytes(8).toString('hex');
        this.component=this.o.component==='gui'?'gui':'service';
        this.version=/^[0-9]+\.[0-9]+\.[0-9]+$/.test(this.o.version||'')?this.o.version:'unknown';
    }
    record(event,value,error){
        if(this.closed||!EVENTS.has(event))return;
        try{
            const critical=['failure','fatal','unhandled','shutdown','exit'].includes(event);
            if(this.rows.length>=32){
                const index=this.rows.findIndex(row=>!['failure','fatal','unhandled','shutdown','exit'].includes(row.event));
                this.dropped++;if(index<0&&!critical)return;
                this.rows.splice(Math.max(0,index),1);
            }
            const row={n:++this.seq,time:Date.now(),event,data:clean(value)};
            if(error)row.error=errorInfo(error);
            this.rows.push(row);
            if(critical){clearTimeout(this.timer);this.timer=null;}
            if(!this.timer){this.timer=setTimeout(()=>{this.timer=null;this.flush();},critical?0:1000);if(this.timer.unref)this.timer.unref();}
        }catch(ignore){/* Diagnostics never interrupt playback. */}
    }
    packet(){
        const value={schema:1,component:this.component,version:this.version,session:this.session,dropped:this.dropped,events:this.rows.splice(0,32)};
        this.dropped=0;return JSON.stringify(value);
    }
    flush(){
        clearTimeout(this.timer);this.timer=null;
        if(this.busy||!this.rows.length)return this.busy||Promise.resolve();
        const text=this.packet();
        this.busy=Promise.resolve().then(()=>{if(this.o.write)return this.o.write(text);}).catch(()=>{this.dropped++;})
            .then(()=>{this.busy=null;if(this.rows.length)return this.flush();});
        return this.busy;
    }
    terminal(event,value,error){
        // Shutdown/fatal observers may have only milliseconds before the SDK exits.
        const closed=this.closed;this.closed=false;
        this.record(event,value,error);
        this.closed=closed;clearTimeout(this.timer);this.timer=null;
        if(!this.rows.length)return;
        try{if(this.o.terminal)this.o.terminal(this.packet());}catch(ignore){}
    }
    close(){this.closed=true;clearTimeout(this.timer);this.timer=null;return this.flush();}
}
module.exports={Trace,clean,errorInfo,memory,sanitizePacket};
