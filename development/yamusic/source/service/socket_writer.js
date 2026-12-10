'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Keep native writes bounded while the GUI uploads/decodes artwork. Node 8
// exposes bufferSize rather than writableLength; neither is a flow-control API.
class SocketWriter {
    constructor(socket,problem,options) {
        this.socket=socket;this.problem=problem||(()=>{});
        this.o=Object.assign({maxBytes:4*1024*1024,maxFrames:128,stallMs:15000},options);
        this.controls=[];this.covers=[];this.bytes=0;this.blocked=false;this.closed=false;this.current=null;
        this.onDrain=()=>{clearTimeout(this.timer);this.blocked=false;this.inflight=null;this.flush();};
        this.onClose=()=>this.close();socket.on('drain',this.onDrain);socket.once('close',this.onClose);
    }
    nativeBytes() {const s=this.socket;return Number(s.writableLength===undefined?s.bufferSize:s.writableLength)||0;}
    fail(code) {
        if(this.closed)return;const fields={reason:'socket',code,bytes:this.bytes+this.nativeBytes()};
        this.close();this.socket.destroy();try{this.problem(fields);}catch(ignore){/* logging cannot prevent cleanup */}
    }
    remove(list,index) {const frame=list.splice(index,1)[0];this.bytes-=frame.bytes;return frame;}
    frame(value,text) {text=text||JSON.stringify(value)+'\n';return {value,text,bytes:Buffer.byteLength(text)};}
    send(value,text,priority) {
        if(this.closed||this.socket.destroyed)return false;
        if(this.nativeBytes()>this.o.maxBytes){this.fail('BUSY');return false;}
        const player=value.ev==='hello'?value.player:value.ev==='player'?value:null;
        if(player)this.current=player.item&&player.item.cover||null;
        const frame=this.frame(value,text),cover=value.ev==='cover'&&typeof value.id==='string';frame.priority=priority||0;
        if(cover){
            // Prefetch and a visible request may finish on the same decoder.
            if(this.blocked&&this.inflight===value.id)return true;
            const duplicate=this.covers.findIndex(f=>f.value.id===value.id);
            if(duplicate>=0)frame.priority=Math.max(frame.priority,this.remove(this.covers,duplicate).priority);
            for(let i=this.controls.length-1;i>=0;i--)if(this.controls[i].value.ev==='cover_error'&&this.controls[i].value.id===value.id)this.remove(this.controls,i);
            this.covers.push(frame);
        }else this.controls.push(frame);
        this.bytes+=frame.bytes;
        while(this.bytes>this.o.maxBytes||this.controls.length+this.covers.length>this.o.maxFrames){
            // Retry notices are optional too. Replacing every evicted image
            // with a mandatory notice would eventually fill maxFrames with
            // tiny messages and disconnect an otherwise healthy GUI.
            const notice=this.controls.findIndex(f=>f.value.ev==='cover_error');
            const noticeBytes=this.controls.reduce((n,f)=>n+(f.value.ev==='cover_error'?f.bytes:0),0);
            if(notice>=0&&(this.controls.length+this.covers.length>this.o.maxFrames||
                    !this.covers.length||noticeBytes>=this.bytes-this.o.maxBytes)){
                this.remove(this.controls,notice);continue;
            }
            if(!this.covers.length){this.fail('BUSY');return false;}
            let at=-1;
            for(let i=this.covers.length-1;i>=0;i--)if(this.covers[i].value.id!==this.current&&
                    (at<0||this.covers[i].priority<this.covers[at].priority))at=i;
            if(at<0)at=this.covers.length-1;
            const dropped=this.remove(this.covers,at);
            // Preserve a small retry notice when discarding a large image;
            // only a much longer flood needs the GUI's 45 s retry deadline.
            const error=this.frame({ev:'cover_error',id:dropped.value.id,code:'BUSY'});
            this.controls.push(error);this.bytes+=error.bytes;
        }
        this.flush();return !this.closed;
    }
    flush() {
        if(this.closed||this.blocked||this.socket.destroyed)return;
        while(this.controls.length||this.covers.length){
            let frame;
            if(this.controls.length)frame=this.remove(this.controls,0);
            else {
                let at=this.covers.findIndex(f=>f.value.id===this.current);
                if(at<0){at=0;for(let i=1;i<this.covers.length;i++)if(this.covers[i].priority>this.covers[at].priority)at=i;}
                frame=this.remove(this.covers,at);
            }
            let ready;
            try{ready=this.socket.write(frame.text);}catch(error){this.fail('RESPONSE');return;}
            if(!ready){
                this.blocked=true;this.inflight=frame.value.ev==='cover'?frame.value.id:null;
                this.timer=setTimeout(()=>this.fail('TIMEOUT'),this.o.stallMs);if(this.timer.unref)this.timer.unref();
                return;
            }
        }
    }
    close() {
        if(this.closed)return;this.closed=true;clearTimeout(this.timer);
        this.socket.removeListener('drain',this.onDrain);this.socket.removeListener('close',this.onClose);
        this.controls=[];this.covers=[];this.bytes=0;this.inflight=null;
    }
}
module.exports={SocketWriter};
