'use strict';
// A cancelled launch must never reopen the window after an explicit app exit.
class Entry {
    constructor(options){this.o=options;this.epoch=0;this.opening=null;this.timer=null;this.closed=false;}
    cancel(){this.closed=true;this.epoch++;clearTimeout(this.timer);this.timer=null;this.opening=null;}
    open(uuid,tries,epoch) {
        if(epoch===undefined) {
            if(this.opening&&!this.closed)return this.opening;
            this.closed=false;epoch=++this.epoch;
        }
        if(this.closed||epoch!==this.epoch)return Promise.resolve();
        const valid=()=>!this.closed&&epoch===this.epoch;
        let again=false,issued=false;
        const pending=Promise.resolve().then(()=>this.o.prepare(uuid)).then(()=>{if(!valid())return null;issued=true;return this.o.open(uuid);})
            .then(()=>{if(valid())this.o.shown();else if(issued&&this.closed)return this.o.close();})
            .catch(error=>{
                if(!valid())return;
                let text=String(error&&error.message||error);try{text+=' '+JSON.stringify(error||{});}catch(ignore){}
                if((tries||1)>1 && /INVALID/.test(text))again=true;
                else this.o.error(error);
            }).then(()=>{
                if(this.opening===pending)this.opening=null;
                if(again&&valid())this.timer=setTimeout(()=>{this.timer=null;this.open(uuid,tries-1,epoch);},800);
            });
        this.opening=pending;return pending;
    }
}
module.exports={Entry:Entry};
