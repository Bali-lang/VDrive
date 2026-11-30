'use strict';
// Read BMW's selection through the installed application's own generated SOME/IP proxy.
const IFACE='de.bmw.infotainment.entertainment.mediasource.MediaSource';
const ACTIVE='activeSourceId', SOURCES='sources';
const unwrap=(v,k)=>v && Object.prototype.hasOwnProperty.call(v,k) ? v[k] : v;
function watcher(ctx,changed,diagnostic) {
    let pending=null, revision=0, available=null, subscribed=false, reason='error',callSequence=0;
    const trace=data=>{try{if(diagnostic)diagnostic(data);}catch(e){}};
    const seen={};
    let lastFocus=null;
    const invalidate=()=>{revision++;if(changed)changed();};
    async function init(){
        const p=await ctx.signals.proxy(IFACE,'1');
        try {
        for(const key of [ACTIVE,SOURCES])await ctx.signals.on(p,key,v=>{
            const raw=unwrap(v,key);
            const value=key===SOURCES && Array.isArray(raw)?JSON.stringify(raw.map(r=>[r.sourceId,r.playerType,r.instanceId,r.selectable]).sort()):raw;
            if(seen[key]!==value){seen[key]=value;invalidate();}
        },ctx.log);
        subscribed=true;
        } catch(e) { subscribed=false; }
        await ctx.signals.onAvailable(p,on=>{if(available!==on){available=on;invalidate();}});
        return p;
    }
    function warm(){
        if(!ctx.signals || !ctx.signals.proxy)return Promise.resolve(null);
        if(!pending)pending=init().catch(()=>{pending=null;return null;});
        return pending;
    }
    async function selected(){
        const p=await warm();
        if(!p){reason='error';return null;}
        const online=typeof p.isAvailable==='function'?await p.isAvailable():available;
        if(online===false){reason='unavailable';return null;}
        if(online!==true || !subscribed){reason='error';return null;}
        const before=revision;
        const read=async key=>unwrap(await p.getValue(key,550),key);
        const id=await read(ACTIVE), rows=await read(SOURCES);
        if(typeof id!=='string' || !id || !Array.isArray(rows)){reason='empty';return null;}
        const matches=rows.filter(r=>r && r.sourceId===id);
        if(matches.length!==1){reason='empty';return null;}
        const r=matches[0];
        if(!['MEDIA_PLAYER',8].includes(r.playerType) || !['OapGenericMedia','40'].includes(r.instanceId)){reason='foreign';return null;}
        reason='changed';
        return await read(ACTIVE)===id && (typeof p.isAvailable==='function'?await p.isAvailable():available)===true && before===revision ? id : null;
    }
    const read=()=>selected().catch(()=>{reason='error';return null;});
    read.activate=async function(current,verify,intent){
        if(!verify)lastFocus=null;
        const p=await warm();
        if(!current() || !p || typeof p.isAvailable!=='function')return 'denied';
        if(await p.isAvailable()===false){
            if(verify && (!lastFocus || lastFocus.intent!==intent || !lastFocus.offline))return 'denied';
            if(!verify)lastFocus={intent,offline:true};
            return 'unavailable';
        }
        const field=async k=>unwrap(await p.getValue(k,450),k);
        const target=rows=>{
            if(!Array.isArray(rows))return null;
            const mp=rows.filter(r=>r && ['MEDIA_PLAYER',8].includes(r.playerType) &&
                ['OapGenericMedia','40'].includes(r.instanceId));
            if(mp.length!==1 || typeof mp[0].sourceId!=='string' || !mp[0].sourceId ||
                rows.filter(r=>r && r.sourceId===mp[0].sourceId).length!==1)return null;
            return mp[0];
        };
        const start=revision;
        const row=target(await field(SOURCES)),active=await field(ACTIVE);
        if(!row || !current() || start!==revision)return 'denied';
        if(verify && (!lastFocus || lastFocus.intent!==intent || row.sourceId!==lastFocus.id))return 'denied';
        const needSelectable=verify?lastFocus.needSelectable:active!==row.sourceId;
        if(active!==row.sourceId){
            if(verify || row.selectable!==true || !current())return 'denied';
            const callId=++callSequence,startAt=Date.now();trace({callId,phase:'dispatch',revision});
            let r;try{r=await p.callMethod('selectSource',{sourceId:row.sourceId},700);}
            catch(e){trace({callId,phase:'rejected',revision,ms:Date.now()-startAt,
                error:{code:e && e.code,message:String(e && e.message || e).slice(0,1800)}});throw e;}
            trace({callId,phase:'result',revision,ms:Date.now()-startAt,result:r && r.result});
            if(!r || ![0,2,'NO_ERROR','SOURCE_ALREADY_SELECTED'].includes(r.result))return 'denied';
        }
        for(let i=0;i<4 && current();i++){
            const before=revision,chosen=target(await field(SOURCES)),id=await field(ACTIVE);
            if(chosen && chosen.sourceId===row.sourceId && id===row.sourceId && (!needSelectable || chosen.selectable===true) && current() &&
                    await p.isAvailable()===true && revision===before){
                if(!verify)lastFocus={intent,id:row.sourceId,needSelectable};
                return 'selected';
            }
            if(verify)return 'denied';
            if(i<3)await new Promise(resolve=>setTimeout(resolve,100));
        }
        return 'denied';
    };
    read.reason=()=>reason;
    read.warm=warm;return read;
}
module.exports={watcher};
