'use strict';
// Volume automation never requests takeover or hands off another player.
const valid=n=>Number.isInteger(n)&&n>=-32768&&n<=32767;
const unwrap=v=>{while(v&&typeof v==='object'&&v.sinkID===undefined&&Object.keys(v).length===1)v=v[Object.keys(v)[0]];return v;};
const list=v=>Array.isArray(v)?v:v&&typeof v==='object'?Object.keys(v).map(k=>v[k]).find(Array.isArray)||[]:[];
class Observer{
    constructor(audio){this.a=audio;this.closed=false;this.sink=null;this.level=null;this.muted=null;this.signed=false;this.positive=false;this.until=0;}
    publish(changed){
        if(this.closed||this.sink===null)return;
        if(changed)this.until=Date.now()+3500;
        const zero=this.muted===true||(!this.signed&&this.positive&&this.level===0);
        const audible=this.muted!==true&&(this.signed?this.level!==null:this.level>0);
        if(this.a.h.volume)this.a.h.volume({available:true,sink:this.sink,sinkName:this.sinkName,value:this.level,maximum:62,muted:this.muted===true,
            silent:zero?true:audible?false:null,until:this.until});
    }
    receive(value,isMute){
        const v=unwrap(value);
        if(this.closed||!v||!Number.isInteger(v.sinkID)||v.sinkID<0||v.sinkID>65535)return;
        if(isMute?!['MS_MUTED','MS_UNMUTED',1,2].includes(v.muteState):!valid(v.volume))return;
        if(this.sink!==null&&v.sinkID!==this.sink)return;
        let state=this;
        if(this.sink===null){
            if(!this.bootstrap)return;
            state=this.bootstrap.get(v.sinkID)||{};
            this.bootstrap.set(v.sinkID,state);
        }
        if(isMute)state.muted=v.muteState===1||v.muteState==='MS_MUTED';
        else{state.level=v.volume;if(v.volume<0)state.signed=true;if(v.volume>0)state.positive=true;}
        if(state===this)this.publish(true);
        else state.until=Date.now()+3500;
    }
    async start(){
        const cc=this.a.manager.cc,d=this.a.manager.ccDescription;
        if(!cc||!d||!d.events||!d.events.volumeChanged||typeof cc.subscribe!=='function'){
            this.a.opts.log('native volume: volumeChanged not available in the CommandControl description');return;
        }
        this.bootstrap=new Map();
        try{
            await cc.subscribe({name:'volumeChanged',onReceive:value=>this.receive(value,false)});
            this.a.opts.log('native volume: volumeChanged subscribed');
            if(d.events.sinkMuteStateChanged)try{await cc.subscribe({name:'sinkMuteStateChanged',onReceive:value=>this.receive(value,true)});}catch(error){this.a.opts.log('volume observer: mute events unavailable');}
            const reply=await cc.callMethod('getListMainSinks',{},2000);if(this.closed)return;
            if(reply&&reply.amError!==undefined&&!['E_OK',0].includes(reply.amError))return;
            const sinks=list(reply).filter(v=>v&&Number.isInteger(v.sinkID)&&v.sinkID>=0&&v.sinkID<=65535);
            const row=sinks.find(v=>v.name==='MainSink')||sinks.find(v=>v.name==='MediaSink_Front');
            if(!row)return;
            this.sink=row.sinkID;
            this.sinkName=row.name;
            const early=this.bootstrap.get(this.sink);
            if(this.level===null)this.level=early&&early.level!==undefined?early.level:valid(row.volume)?row.volume:null;
            if(this.muted===null){
                if(early&&early.muted!==undefined)this.muted=early.muted;
                else if(['MS_MUTED','MS_UNMUTED',1,2].includes(row.muteState))this.muted=row.muteState===1||row.muteState==='MS_MUTED';
            }
            this.signed=this.signed||!!(early&&early.signed)||(valid(row.volume)&&row.volume<0);
            this.positive=this.positive||!!(early&&early.positive)||(valid(row.volume)&&row.volume>0);
            this.until=Math.max(this.until,early&&early.until||0);
            this.publish(false);
        }finally{this.bootstrap=null;}
    }
    close(){this.closed=true;}
}
class VolumePause{
    constructor(player){this.p=player;this.latest=null;this.zeroPending=false;this.hold=null;this.serial=0;this.dirty=false;this.running=null;this.closed=false;}
    cancel(){this.hold=null;this.zeroPending=false;this.serial++;}
    update(value){
        if(value.interrupted){
            const held=this.hold,a=this.p.audio,baseline=held&&held.baseline||[];
            if(!held||!Array.isArray(value.routes)||value.routes.some(row=>[1,2,'CS_CONNECTED','CS_CONNECTING'].includes(row.connectionState)&&
                (row.sourceID===a.manager.source||row.sinkID===a.manager.sink)&&!baseline.some(old=>old.mainConnectionID===row.mainConnectionID&&old.sourceID===row.sourceID&&old.sinkID===row.sinkID)))this.cancel();
            return;
        }
        if(value.available===false){this.cancel();this.latest=null;this.zeroPending=false;return;}
        if(value.available===true&&typeof value.silent==='boolean'){
            if(value.silent!==this.latest)this.zeroPending=value.silent&&this.p.state==='playing';
            this.latest=value.silent;
        }
        this.check();
    }
    check(){
        if(this.closed||this.latest===null)return;
        this.dirty=true;if(this.running)return;
        this.running=Promise.resolve().then(async()=>{while(this.dirty&&!this.closed){this.dirty=false;await this.step();}})
            .catch(error=>{this.cancel();this.p.o.log('volume pause: '+String(error.code||error.message).slice(0,120));})
            .then(()=>{this.running=null;if(this.dirty&&!this.closed)this.check();});
    }
    async step(){
        const p=this.p,a=p.audio,item=p.item(),serial=this.serial;
        if(this.zeroPending&&this.latest===true&&p.state==='playing'&&item){
            const gen=p.gen,path=a.file,scope=p.scope();
            if(!a.ownsConnection||!await a.ownsConnection()||serial!==this.serial||p.gen!==gen||this.latest!==true||p.state!=='playing')return;
            const baseline=a.volumeBaseline?await a.volumeBaseline():[];
            if(serial!==this.serial||p.gen!==gen||this.latest!==true||p.state!=='playing')return;
            // Consume this zero transition before pause emits another player state.
            this.zeroPending=false;
            const pending=p.pause(),paused=p.gen;
            this.hold={generation:paused,id:item.id,path,scope,baseline};
            await pending;
            if(serial!==this.serial||p.gen!==paused||p.state!=='paused'||p.scope()!==scope)this.hold=null;
            if(this.latest===false)this.dirty=true;
        }else if(this.latest===false&&this.hold){
            const held=this.hold;this.hold=null;
            const current=()=>!this.closed&&serial===this.serial&&this.latest===false&&p.gen===held.generation&&p.state==='paused'&&p.item()&&p.item().id===held.id&&p.scope()===held.scope;
            if(!current()||!a.canVolumeResume||!await a.canVolumeResume(held.path,current,held.baseline)||!current())return;
            // takeSource=false skips both handoff and explicit Play takeover.
            if(p.o.mgaAudio)p.o.mgaAudio.userIntent(()=>serial===this.serial&&this.latest===false&&p.item()&&p.item().id===held.id&&p.scope()===held.scope,true);
            const pending=p.load(p.elapsed,false),generation=p.gen;
            await pending;
            if(serial===this.serial&&p.gen===generation&&p.state==='error'){p.state='paused';p.error='';p.emit();}
        }
    }
    close(){this.closed=true;this.cancel();}
}
module.exports={Observer,VolumePause};
