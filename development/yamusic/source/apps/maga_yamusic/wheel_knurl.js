'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const IFACE='de.bmw.infotainment.controlelements.SteeringWheelPushButton';
const STEP='statusRotarySteps',PRESS='statusRotaryPress';
function unwrap(value,member){
    for(let n=0;n<4 && value && typeof value==='object' && !Array.isArray(value);n++){
        if(Object.prototype.hasOwnProperty.call(value,member))value=value[member];
        else{const keys=Object.keys(value);if(keys.length!==1)break;value=value[keys[0]];}
    }
    return value;
}
function number(value){
    return typeof value==='number' && Number.isInteger(value)?value:
        typeof value==='string' && /^\d{1,3}$/.test(value)?Number(value):null;
}
function watch(ctx,owns,turn,press,report,options){
    const o=options||{},slots={};
    let closed=false,held=null,ready=false,accepted=0;
    [STEP,PRESS].forEach(name=>{slots[name]={sub:null,ok:false,online:false,seen:false,events:0};});
    function status(){return 'rotary '+(ready?'available':'unavailable')+' notifications='+slots[STEP].events+'/'+slots[PRESS].events+' accepted='+accepted;}
    function publish(){
        const on=!closed && [STEP,PRESS].every(name=>slots[name].ok && slots[name].online);
        if(on!==ready){ready=on;held=null;if(o.availability)o.availability(on);}
        if(report && !closed)report(status());
    }
    function valid(captured){
        const owner=owns();
        return !closed && ready && owner && (!captured || captured.value===owner)?owner:null;
    }
    function receive(name,value,captured){
        if(closed)return;
        slots[name].events++; // Count native notifications before ownership/availability guards.
        const owner=valid(captured);
        if(!owner){held=null;return;}
        if(name===STEP){
            const code=number(unwrap(value,'operationStepsKnurlSteeringWheel'));
            if(code===126 || code===128){accepted++;turn(code===128?1:-1,owner);}
        }else{
            const raw=unwrap(value,'operationPushButtonKnurlSteeringWheel');
            const released=raw==='INITSKEINE_BETAETIGUNG' || raw==='INIT__S__KEINE_BETAETIGUNG';
            const code=raw==='RAENDELRAD_GEDRUECKT'?1:released?0:number(raw);
            if(code===1)held=owner;
            else if(code===0){const was=held;held=null;if(was && was===owner){accepted++;press(owner);}}
            else held=null; // Unknown/cancelled data cannot release a held press.
        }
    }
    function stop(slot){
        if(!slot.sub || !slot.sub.shutdown)return;
        const sub=slot.sub;slot.sub=null;
        Promise.resolve().then(()=>sub.shutdown()).catch(()=>{});
    }
    // signals.watch only reports an error when ALL fields fail. Separate watches
    // make a missing rotary OR press subscription fail closed.
    [STEP,PRESS].forEach(name=>{
        const slot=slots[name];
        Promise.resolve().then(async()=>{
            if(closed)return;
            if(!ctx.signals || !ctx.signals.watch)throw new Error('signals unavailable');
            slot.sub=await ctx.signals.watch(IFACE,'1',{[name]:(value,captured)=>receive(name,value,captured)},ctx.log,{
                initial:false,capture:owns,availability:on=>{if(!closed){slot.seen=true;slot.online=on===true;publish();}}
            });
            if(closed){stop(slot);return;}
            if(!slot.sub || slot.sub.error)throw new Error('subscription failed');
            slot.ok=true;
            if(!slot.seen && slot.sub.available===true)slot.online=true;
            publish();
        }).catch(()=>{
            slot.ok=false;slot.online=false;held=null;stop(slot);publish();
            if(report && !closed)report('rotary '+name+' subscription unavailable');
        });
    });
    return {close:()=>{closed=true;held=null;publish();[STEP,PRESS].forEach(name=>stop(slots[name]));},
        reset:()=>{held=null;},steps:(v,c)=>receive(STEP,v,c),press:(v,c)=>receive(PRESS,v,c),status:status,
        available:()=>ready};
}
module.exports={watch:watch,IFACE:IFACE,STEP:STEP,PRESS:PRESS};
