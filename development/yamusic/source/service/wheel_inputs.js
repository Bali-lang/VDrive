'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// BMW skip inputs. One skip on release; no auto-repeat,
// synthetic controller events, volume interpretation, or global button grab.
const IFACE='de.bmw.infotainment.controlelements.SteeringWheelPushButton';
const FIELD='operationPushButtonAudioAutomaticTuningSteeringWheel';
const CENTER_IFACE='de.bmw.infotainment.controlelements.CenterStack',CENTER_FIELD='statusPushButtonSkip';
const KNOWN={KEINE_AKTION:0,SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS:1,SUCHLAUF_AUFWAERTS_MENUE_SKIP_RECHTS:2,SIGNAL_UNBEFUELLT:3,
    TASTE_SKIP_MINUS_LINKS_BETAETIGT:1,TASTE_SKIP_MINUS_RECHTS_BETAETIGT:2,SIGNAL_UNGUELTIG:3};
const LEGACY={iface:IFACE,name:'statusSearchSwitch1',member:FIELD,positive:'SUCHLAUF_AUFWAERTS_MENUE_SKIP_RECHTS'};
const CENTER={iface:CENTER_IFACE,name:CENTER_FIELD,member:CENTER_FIELD,positive:'TASTE_SKIP_MINUS_RECHTS_BETAETIGT'};
function watchField(ctx,owns,send,report,spec,configuration){
    const IFACE=spec.iface,FIELD=spec.member;
    let closed=false,subscription=null,last=0,held=null,enabled=false,unknown=null,enumKnown=false;
    const aliases=Object.assign(Object.create(null),KNOWN),codes={0:0,1:1,2:2,3:3};
    let provider='unknown',subState='starting',events=0;
    function status(){return spec.name+' '+subState+' provider='+provider+' notifications='+events;}
    function log(text){if(spec!==LEGACY && text.indexOf(spec.name)!==0)text=spec.name+' '+text;if(ctx.log && ctx.log.info)ctx.log.info('steering wheel: '+text);if(report)report(text);}
    function receive(value,captured){
        if(closed || !enabled)return;
        events++;
        if(captured && captured.value!==owns()){
            held=null;last=0;log('ignored input after playback generation changed');return;
        }
        let raw=value,typed=typeof value==='string';
        for(let i=0;i<4 && raw && typeof raw==='object' && !Array.isArray(raw);i++){
            if(Object.prototype.hasOwnProperty.call(raw,FIELD)){raw=raw[FIELD];typed=true;}
            else{const keys=Object.keys(raw);if(keys.length!==1)break;raw=raw[keys[0]];}
        }
        let code=typeof raw==='number' || (typeof raw==='string' && /^\d+$/.test(raw))?codes[raw]:typeof raw==='string'?aliases[raw]:undefined;
        // Without an enum table, a typed BMW enum notification can still end
        // a held rocker direction, as in RideTube. Never release on bad data.
        if(spec===LEGACY && code===undefined && !enumKnown && held && typed && typeof raw==='string' && /^[A-Z][A-Z0-9_]{2,95}$/.test(raw))code=0;
        if(!Number.isInteger(code)){
            const label=String(typeof raw==='object'?'object':raw).slice(0,80);
            if(label!==unknown){unknown=label;log('unrecognised value '+label);}
            return;
        }
        if(code===3 || code===last)return;
        last=code;log('input '+code);
        const owner=owns(),was=held;
        held=code===0?null:{command:code===1?'previous':'next',owner:owner};
        // RideTube also ends the old press on a direct change of direction.
        if(was){
            if(was.owner && was.owner===owner){log(was.command);send(was.command,was.owner);}
            else log('ignored '+was.command+(!was.owner?' without playing owner at press':!owner?' without playing owner at release':' after playback generation changed'));
        }
    }
    function shutdown(){if(subscription && subscription.shutdown)Promise.resolve().then(()=>subscription.shutdown()).catch(()=>{});}
    Promise.resolve().then(async()=>{
        if(!ctx.signals || !ctx.signals.watch)throw new Error('Нет интерфейса кнопок руля');
        // A non-direction state of this BMW rocker ends the previous press.
        try{
            const cfg=configuration || ctx.signals.loadConfig(IFACE);
            function enums(node){
                if(!node || typeof node!=='object')return;
                if(node.t==='Enum' && node.e && Object.prototype.hasOwnProperty.call(node.e,spec.positive)){
                    enumKnown=true;
                    Object.keys(node.e).forEach(name=>{
                        const wire=node.e[name];if(!Number.isInteger(wire))return;
                        if(spec!==LEGACY && !Object.prototype.hasOwnProperty.call(KNOWN,name))return;
                        const dir=Object.prototype.hasOwnProperty.call(KNOWN,name)?KNOWN[name]:wire===3?3:0;
                        aliases[name]=dir;codes[wire]=dir;
                    });
                }
                const children=Array.isArray(node.e)?node.e:[node.e];children.forEach(enums);
            }
            enums(cfg.fields[spec.name].schema);
        }catch(error){/* watch reports an absent descriptor; known numeric values remain valid */}
        // watch can synchronously deliver its first getter/subscription update.
        enabled=true;
        subscription=await ctx.signals.watch(IFACE,'1',{[spec.name]:receive},ctx.log,{
            initial:false, capture:owns, availability:on=>{
                if(closed)return;
                provider=on?'available':'unavailable';
                if(!on){last=0;held=null;}
                log(status());
            }
        });
        if(closed){shutdown();return;}
        if(!subscription || subscription.error)throw new Error(subscription && subscription.error || 'Нет подписки кнопок руля');
        subState='subscribed';log(status());
    }).catch(error=>{enabled=false;subState='unavailable '+String(error.message).slice(0,80);if(!closed)log(status());});
    return {close:()=>{closed=true;held=null;shutdown();},reset:()=>{last=0;held=null;},receive:receive,status:status};
}
function watch(ctx,owns,send,report){
    let last=null;
    function dispatch(source){return (command,owner)=>{
        const now=Date.now();
        if(last && last.source!==source && last.command===command && last.owner===owner && now-last.at<400){
            last=null;
            if(report)report('duplicate '+source+' '+command);return;
        }
        last={source:source,command:command,owner:owner,at:now};send(command,owner,source);
    };}
    const legacy=watchField(ctx,owns,dispatch(LEGACY.name),report,LEGACY);
    let center=null;
    try{
        const cfg=ctx.signals.loadConfig(CENTER_IFACE),field=cfg.fields && cfg.fields[CENTER_FIELD];
        if(field && field.event && field.event.id)center=watchField(ctx,owns,dispatch(CENTER.name),report,CENTER,cfg);
    }catch(error){/* Optional on firmware without this notifier. */}
    return {close:()=>{legacy.close();if(center)center.close();},reset:()=>{last=null;legacy.reset();if(center)center.reset();},receive:legacy.receive,
        status:()=>legacy.status()+(center?' | '+center.status():'')};
}
module.exports={watch:watch,IFACE:IFACE,FIELD:FIELD,CENTER_IFACE:CENTER_IFACE,CENTER_FIELD:CENTER_FIELD};
