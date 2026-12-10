'use strict';
// A cancelled launch must never reopen the window after an explicit app exit.
class Entry {
    constructor(options){this.o=options;this.epoch=0;this.opening=null;this.timer=null;this.closed=false;}
    cancel(){this.forgetTap();this.closed=true;this.epoch++;clearTimeout(this.timer);this.timer=null;this.opening=null;}
    forgetTap() { this.lastTap=null; }
    tap(uuid,tries) {
        const last=this.lastTap,now=Date.now();
        if(last && !this.closed && last.uuid===uuid && now-last.at<3000)return last.done;
        const tap={uuid,at:now};
        this.lastTap=tap;
        tap.done=this.open(uuid,tries);
        return tap.done;
    }
    open(uuid,tries,epoch) {
        if(epoch===undefined) {
            if(this.opening&&!this.closed)return this.opening;
            this.closed=false;epoch=++this.epoch;
        }
        if(this.closed||epoch!==this.epoch)return Promise.resolve();
        const valid=()=>!this.closed&&epoch===this.epoch;
        let again=false,issued=false;
        const pending=Promise.resolve().then(()=>this.o.prepare(uuid)).then(()=>{if(!valid())return null;issued=true;
                return Promise.resolve(this.o.open(uuid)).catch(error=>{
                    if(!valid() || !this.o.openMapped || !/INVALID_UUID/.test(String(error && error.message || error)))throw error;
                    return this.o.openMapped(uuid);
                });})
            .then(()=>{if(valid())this.o.shown();else if(issued&&this.closed)return this.o.close();})
            .catch(error=>{
                if(!valid())return;
                let text=String(error&&error.message||error);try{text+=' '+JSON.stringify(error||{});}catch(ignore){}
                if((tries||1)>1 && /INVALID/.test(text))again=true;
                else {this.forgetTap();this.o.error(error);}
            }).then(()=>{
                if(this.opening===pending)this.opening=null;
                if(again&&valid())this.timer=setTimeout(()=>{this.timer=null;this.open(uuid,tries-1,epoch);},800);
            });
        this.opening=pending;return pending;
    }
}
// Host visibility/focus identifies the page BMW actually returned to. A
// programmatic pop already changed the app model before asking BMW to close.
class HostHistory {
    constructor(limit,move,back) {
        this.limit=limit; this.move=move; this.back=back; this.reset();
    }
    reset() { this.level=-1; this.pending=null; this.restoring=false; }
    sync(depth) {
        if(this.level<0 || this.pending!==null || this.restoring)return;
        const target=Math.min(this.limit,Math.max(0,depth));
        if(target===this.level)return;
        const from=this.level,to=from+(target>from?1:-1);
        this.pending=to;
        Promise.resolve().then(()=>this.pending===to && this.move(from,to)).catch(()=>{
            if(this.pending===to)this.pending=null;
        });
    }
    shown(level) {
        if(level===this.level)return;
        const old=this.level,expected=this.pending;
        if(expected!==null && level!==expected && level>old)return;
        this.level=level;this.pending=null;
        if(old<=level || expected===level)return;
        this.restoring=true;
        try { for(let n=old;n>level;n--)this.back(); }
        finally { this.restoring=false; }
    }
}
module.exports={Entry,HostHistory};
