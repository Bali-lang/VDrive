'use strict';
// The music decoder writes PCM directly. A progressing native MediaPlayer
// belongs to a different application.
const U=require('./util');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function progressing(a,b){
    return a && b && a.playing===true && b.playing===true &&
        Number.isFinite(a.elapsed) && a.elapsed>=0 && Number.isFinite(b.elapsed) && b.elapsed>a.elapsed;
}
function quiet(sample){
    return sample && (sample.state==='PLAYER_STATE_STOP' || sample.state==='PLAYER_STATE_PAUSE');
}
function comparable(sample){
    return sample && (sample.state==='PLAYER_STATE_UNKNOWN' ||
        sample.state==='PLAYER_STATE_PLAY' && Number.isSafeInteger(sample.elapsed) && sample.elapsed>=0 &&
        Number.isSafeInteger(sample.total) && sample.total>0 && sample.elapsed<=sample.total);
}
function same(a,b){
    return comparable(a) && comparable(b) && a.state===b.state &&
        a.elapsed===b.elapsed && a.total===b.total && a.path===b.path;
}
class NativePlayback{
    constructor(sample,takeover,interval){
        this.sample=sample;this.takeover=takeover;this.interval=interval||450;this.serial=0;
    }
    async read(){
        if(!this.reading){
            const request=Promise.resolve().then(()=>this.sample()).catch(()=>null);
            this.reading=request;request.then(()=>{if(this.reading===request)this.reading=null;});
        }
        let timer;const timeout=new Promise(resolve=>{timer=setTimeout(()=>resolve(null),2000);});
        try{return await Promise.race([this.reading,timeout]);}finally{clearTimeout(timer);}
    }
    async fresh(){
        const prior=this.reading;
        if(prior){await this.read();if(this.reading===prior)return null;}
        return this.read();
    }
    async before(current){
        this.stop();const serial=this.serial,first=await this.fresh();
        if(serial!==this.serial || !current())return;
        this.previous=first;
        if(quiet(first))return;
        if(comparable(first)){
            for(let i=0;i<3;i++){
                await wait(this.interval);
                const next=await this.fresh();if(serial!==this.serial || !current())return;
                if(progressing(this.previous,next))throw U.error('Медиаканал занят другим приложением.','AUDIO_BUSY');
                this.previous=next;
                if(quiet(next))return;
                if(!same(first,next))break;
                if(i===2){this.baseline=first;return;}
            }
        }
        throw U.error('BMW не подтвердил состояние медиаплеера. Повторите запуск.','AUDIO_ROUTE_STATE');
    }
    bind(birth){this.birth=birth;if(!Number.isSafeInteger(birth))this.baseline=null;}
    observe(sample){
        if(!same(this.baseline,sample))this.baseline=null;
        const taken=sample && sample.routeGone || progressing(this.previous,sample);
        this.previous=sample;return taken;
    }
    canRelease(sample,birth){
        return !!(quiet(sample) || birth===this.birth && same(this.baseline,sample));
    }
    start(){
        if(this.running)return;
        this.running=true;const serial=this.serial;
        const tick=async()=>{
            if(serial!==this.serial)return;
            const sample=await this.read();if(serial!==this.serial)return;
            if(this.observe(sample)){this.stop();this.takeover();return;}
            if(this.onSample)this.onSample(sample);
            if(serial!==this.serial)return;
            this.timer=setTimeout(tick,this.interval);if(this.timer.unref)this.timer.unref();
        };
        this.timer=setTimeout(tick,this.interval);if(this.timer.unref)this.timer.unref();
    }
    stop(){clearTimeout(this.timer);this.running=false;this.previous=this.baseline=this.birth=null;this.serial++;}
}
module.exports={NativePlayback};
