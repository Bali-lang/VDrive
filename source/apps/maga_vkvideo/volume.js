'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Observe BMW MainSink volume. This module never writes volume or audio focus.
const IFACE='org.genivi.am.commandinterface.CommandControl',TTL=2000;
const unwrap=v=>{while(v&&typeof v==='object'&&!Array.isArray(v)&&v.sinkID===undefined&&Object.keys(v).length===1)v=v[Object.keys(v)[0]];return v;};
const list=(v,k)=>Array.isArray(v)?v:v&&Array.isArray(v[k])?v[k]:[];
const id=n=>Number.isInteger(n)&&n>=0&&n<=65535;
const level=n=>Number.isInteger(n)&&n>=0&&n<=32767;
const visual=n=>Number.isInteger(n)&&n>=0&&n<=100;
const muted=v=>v==='MS_MUTED'||v===1?true:v==='MS_UNMUTED'||v===2?false:null;
function watch(ctx,change,options){
    const now=options&&options.now||Date.now,signals=ctx.signals,sinks=new Map();
    if(!signals||!signals.proxy||!signals.on)return{ready:Promise.resolve(),close(){}};
    let proxy,closed=false,online=null,epoch=0,main=null,seeding;
    const log=text=>{if(ctx.log&&ctx.log.warn)ctx.log.warn('volume: '+text);};
    function sink(n){if(!sinks.has(n)){if(sinks.size>=64)return null;sinks.set(n,{raw:null,vis:null,visSeen:false,muted:false,observedMute:false,rawMax:62,event:null});}return sinks.get(n);}
    function publish(n,s,at,was){
        if(closed||online===false||n!==main||now()-at>=TTL)return;
        const v=s.visSeen?s.vis:s.raw;if(v===null&&!s.muted)return;
        change({value:v===null?0:v,maximum:s.visSeen?100:s.rawMax,visual:s.visSeen,muted:s.muted,
            direction:was===null||was===undefined||s.muted?0:Math.sign(v-was),until:at+TTL});
    }
    function receive(value,kind){
        const m=unwrap(value);if(closed||online===false||!m||!id(m.sinkID))return;
        const s=sink(m.sinkID);if(!s)return;
        let next,was=s.visSeen?s.vis:s.raw;
        if(kind==='property'){
            if(!m.soundProperty||m.soundProperty.type!==44||!visual(m.soundProperty.value))return;
            was=s.visSeen?s.vis:null;next=m.soundProperty.value;s.vis=next;s.visSeen=true;
        }else if(kind==='notification'){
            if(!m.notification||[91,1].indexOf(m.notification.type)<0||!visual(m.notification.value))return;
            was=s.visSeen?s.vis:null;next=m.notification.value;s.vis=next;s.visSeen=true;
        }else if(kind==='raw'){
            if(!level(m.volume))return;s.raw=m.volume;s.rawMax=Math.max(62,s.rawMax,m.volume);if(s.visSeen)return;
        }else{
            next=muted(m.muteState);if(next===null)return;s.observedMute=true;if(next===s.muted)return;s.muted=next;was=null;
        }
        const at=now();s.event={at,was};publish(m.sinkID,s,at,was);
    }
    async function seed(cfg,ticket){
        let chosen=1;
        if(cfg.methods&&cfg.methods.getListMainSinks){
            try{
                const r=await signals.call(proxy,'getListMainSinks',{},2000);if(closed||ticket!==epoch)return;
                if(r&&r.amError!==undefined&&['E_OK',0].indexOf(r.amError)<0)throw Error('catalogue unavailable');
                const all=list(r,'listMainSinks'),row=all.find(v=>v&&/^mainsink$/i.test(String(v.name||'')))||all.find(v=>v&&v.sinkID===1);
                if(!row||!id(row.sinkID)){change(null);return;}
                chosen=row.sinkID;const s=sink(chosen);if(!s)return;
                if(s.raw===null&&level(row.volume)){s.raw=row.volume;s.rawMax=Math.max(62,row.volume);}
                if(!s.observedMute&&muted(row.muteState)!==null)s.muted=muted(row.muteState);
            }catch(e){if(closed||ticket!==epoch)return;log('MainSink catalogue unavailable; using sink 1');}
        }
        if(closed||ticket!==epoch)return;main=chosen;
        const s=sink(chosen);if(!s)return;if(s.event)publish(chosen,s,s.event.at,s.event.was);
        if(cfg.methods&&cfg.methods.getListMainSinkSoundProperties)try{
            const r=await signals.call(proxy,'getListMainSinkSoundProperties',{sinkID:chosen},2000);
            if(closed||ticket!==epoch)return;
            const p=list(r,'listSoundProperties').find(v=>v&&v.type===44);
            if(p&&visual(p.value)&&s.vis===null)s.vis=p.value;
        }catch(e){/* Raw events remain available. A seed never displays the pill. */}
    }
    const ready=Promise.resolve().then(async()=>{
        if(!signals||!signals.proxy||!signals.on)throw Error('vehicle signals unavailable');
        const cfg=signals.loadConfig(IFACE);proxy=await signals.proxy(IFACE,'1');
        if(closed){if(proxy.shutdown)await proxy.shutdown();return;}
        const events=[['mainSinkSoundPropertyChanged','property'],['sinkNotification','notification'],['volumeChanged','raw'],['sinkMuteStateChanged','mute']];
        let subscriptions=0;
        for(const row of events){
            if(!cfg.events||!cfg.events[row[0]])continue;
            try{await signals.on(proxy,row[0],value=>receive(value,row[1]),ctx.log);subscriptions++;}catch(e){log(row[0]+' unavailable');}
            if(closed)return;
        }
        if(!subscriptions)throw Error('volume notifications unavailable');
        function availability(on){
            if(closed||online===!!on)return;online=!!on;const ticket=++epoch;main=null;
            if(!online){sinks.clear();change(null);return;}
            seeding=seed(cfg,ticket);return seeding;
        }
        if(signals.onAvailable)try{await signals.onAvailable(proxy,availability);}catch(e){log('availability notifications unavailable');}
        if(online===null)availability(true);if(seeding)await seeding;
    }).catch(e=>{if(!closed){change(null);log(e.message);}});
    return {ready,close(){if(closed)return;closed=true;epoch++;sinks.clear();change(null);if(proxy&&proxy.shutdown)Promise.resolve().then(()=>proxy.shutdown()).catch(()=>{});}};
}
function draw(cv,v,full){
    if(!v||!(v.until>0)||!Number.isFinite(v.value))return;
    const native=!!(full&&cv.own&&cv.place&&cv.place.full),W=native?cv.place.w:1600;
    if(cv.xf){if(native)cv.xf(1,0,0);else cv.xf();}
    const w=420,h=72,x=(W-w)/2,y=native?24:12,my=y+h/2;
    cv.roundRect(x,y,w,h,22,'#101b2af2');cv.strokeRoundRect(x,y,w,h,22,1,'#5fb2ff70');
    cv.fillRect(x+24,my-7,10,14,'#f5f7fa');cv.quad([[x+33,my-7],[x+47,my-18],[x+47,my+18],[x+33,my+7]],'#f5f7fa');
    if(v.muted){cv.line(x+54,my-8,x+68,my+8,3,'#ff6b6b');cv.line(x+68,my-8,x+54,my+8,3,'#ff6b6b');}
    else if(v.value>0)cv.arc(x+48,my,14,18,40,140,'#f5f7fa');
    const bx=x+86,bw=220,k=v.muted||!(v.maximum>0)?0:Math.max(0,Math.min(1,v.value/v.maximum));
    cv.roundRect(bx,my-5,bw,10,5,'#ffffff28');if(k>0)cv.roundRect(bx,my-5,Math.max(10,bw*k),10,5,'#0a7cff');
    cv.text(v.muted?'—':String(v.value),x+350,my+10,29,'#f5f7fa',{literal:true,font:'bold',align:'center'});
    if(v.direction){const d=v.direction>0?-1:1,ax=x+395;cv.quad([[ax-7,my-5*d],[ax+7,my-5*d],[ax,my+7*d],[ax-7,my-5*d]],v.direction>0?'#4fe0a8':'#ffc56b');}
    if(cv.xf)cv.xf();
}
module.exports={watch,draw,TTL};
