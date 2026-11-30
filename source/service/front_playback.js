'use strict';

// The front media display reports whole seconds, including for an OAP item
// whose menuEntry and trackId are both the Int64 sentinel "0".
const descriptor={
    key:'HmiMediaState',id:'de.bmw.infotainment.hmi.hmimediastate.HmiMediaState',serviceId:45181,inst:'HMI_CID',
    proxy:{instances:'HMI_CID',attributes:{menu:'rs',playerMetadata:'rs',trackProgress:'r'}}
};
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function read(proxy,key){
    const value=await proxy.getValue(key,600);
    return value && Object.prototype.hasOwnProperty.call(value,key)?value[key]:value;
}
function key(v){
    if(typeof v==='string' && /^-?\d+$/.test(v))return v;
    return Number.isSafeInteger(v)?String(v):null;
}
function sec(v){return key(v)!==null && Number.isSafeInteger(Number(v)) && Number(v)>=0?Number(v):NaN;}
function matchingText(metadata,items){
    if(!Array.isArray(items))return false;
    return ['firstLine','secondLine'].some(line=>{
        const type=metadata[line+'Type'], text=metadata[line+'Text'];
        if(typeof text!=='string' || !text.trim())return false;
        const nativeKey={ARTIST:5,TITLE:3,ALBUM:7}[type];
        return !!nativeKey && items.some(r=>r && (r.key===type || r.key===nativeKey) && r.value && r.value.stringValue===text);
    });
}
async function sample(front,mp){
    const v=await Promise.all([read(front,'menu'),read(front,'playerMetadata'),read(front,'trackProgress'),
        read(mp,'currentItemTime'),read(mp,'currentItemMetadata')]);
    const [menu,meta,t,n,items]=v;
    if(!menu || !meta || !t || !n || ![menu,meta,t].every(x=>x.sink==='FRONT' || x.sink===0))return null;
    // Registered selections (radio, USB, CarPlay, etc.) have their own IDs.
    // On this MGU OapGenericMedia has no menu entry, and presents the current
    // item's native artist and clock on the active FRONT media display.
    if(key(menu.selectedEntryId)!=='0' || key(t.menuEntry)!=='0' || key(meta.menuEntry)!=='0')return {foreign:true};
    const track=key(t.trackId);
    if(track===null || track!==key(meta.trackId) || t.hasProgress!==true || !matchingText(meta,items))return null;
    const elapsed=sec(t.elapsed),total=sec(t.total);
    if(!Number.isFinite(elapsed) || !Number.isFinite(total) || total<2 || elapsed>total ||
        !Number.isFinite(n.elapsed) || !Number.isFinite(n.total) || n.total<=0 ||
        Math.abs(total*1000-n.total)>1100 || Math.abs(elapsed*1000-n.elapsed)>1600)return null;
    return {track,elapsed,total,native:n.elapsed,duration:n.total,at:Date.now(),
        label:JSON.stringify([meta.firstLineType,meta.firstLineText,meta.secondLineType,meta.secondLineText])};
}
// A foreground-source change invalidates both previously observed clocks, including
// a switch away and back to the same numeric FRONT entry.
async function watch(front){
    const state={revision:0,ready:false};
    try{
        const seen={};
        for(const k of ['menu','playerMetadata']){
            await front.subscribe({name:k,onReceive:v=>{
                const item=v && v[k] || v;
                const sig=JSON.stringify(!item?null:k==='menu'?[item.sink,item.selectedEntryId]:
                    [item.sink,item.menuEntry,item.trackId,item.firstLineType,item.firstLineText,item.secondLineType,item.secondLineText]);
                if(seen[k]!==sig){state.revision++;seen[k]=sig;}
            }});
        }
        await front.subscribeToAvailability(()=>{state.revision++;});
        state.ready=true;
    }catch(e){/* Without notifications confirm takes both samples on demand. */}
    return state;
}
function progressed(a,b){
    const dt=b.at-a.at;
    return dt>=0 && dt<=2400 && a.track===b.track && a.label===b.label &&
        a.duration===b.duration && a.total===b.total && b.elapsed>a.elapsed &&
        b.native>a.native && b.native-a.native<=dt+700 && (b.elapsed-a.elapsed)*1000<=dt+1300;
}
function record(history,p,epoch){
    if(!history)return;
    if(!p || p.foreign || epoch!==history.watch.revision){history.points=[];return;}
    if(history.epoch!==epoch){history.points=[];history.epoch=epoch;}
    history.points=history.points.filter(x=>p.at-x.at<=2200);
    if(!history.points.length || p.at-history.points[history.points.length-1].at>=250)
        history.points=history.points.slice(-5).concat(p);
}
async function observe(front,mp,current,history){
    const epoch=history.watch.revision;
    try{
        const p=await sample(front,mp);
        if(current())record(history,p,epoch);
    }catch(e){if(current())history.points=[];}
}
async function confirm(front,mp,current,paused,history) {
    if(!front || !current())return null;
    try{
        if(!await front.isAvailable())return null;
        const epoch=history && history.watch.revision;
        const intact=()=>current() && (!history || history.watch.revision===epoch);
        const first=await sample(front,mp);
        if(!intact())return null;
        const recent=history && history.epoch===epoch && history.points.slice();
        record(history,first,epoch);
        if(!first || first.foreign)return first && first.foreign?'foreign':null;
        // Always fetch the current FRONT metadata, clock and native clock. Previous
        // samples replace only the wait for a second one-second display tick.
        if(recent && recent.some(p=>progressed(p,first)) && await front.isAvailable() && intact())return 'front';
        const until=Date.now()+2200;
        while(intact() && Date.now()<until){
            await wait(160);
            if(!intact())return null;
            const next=await sample(front,mp);
            if(!intact())return null;
            record(history,next,epoch);
            if(!next || !intact())return null;
            if(next.foreign)return 'foreign';
            if(next.track!==first.track || next.label!==first.label || next.duration!==first.duration ||
                    next.total!==first.total || next.elapsed<first.elapsed || next.native<first.native)return null;
            const still=paused && next.elapsed===first.elapsed && next.native===first.native;
            if((progressed(first,next) || still) && await front.isAvailable() && intact())return 'front';
        }
    }catch(e){if(history)history.points=[];}
    return null;
}
const center={key:'CenterStack',id:'de.bmw.infotainment.controlelements.CenterStack',serviceId:46340,inst:'1',
    proxy:{instances:'1',attributes:{statusPushButtonSkip:'rs'}}};
async function listenCenter(proxy,press){
    const name='statusPushButtonSkip',neutral='KEINE_AKTION',invalid='SIGNAL_UNGUELTIG';
    const actions={TASTE_SKIP_MINUS_RECHTS_BETAETIGT:'next',TASTE_SKIP_MINUS_LINKS_BETAETIGT:'previous'};
    let armed=false,initial=true,revision=0;
    const value=x=>typeof x==='string'?x:x && x[name];
    const baseline=async()=>{
        const rev=++revision;initial=true;armed=false;
        try{
            const k=value(await proxy.getValue(name,650));
            if(revision===rev){initial=false;armed=k===neutral || k===invalid;}
        }catch(e){/* A neutral notification can also establish the baseline. */}
    };
    await proxy.subscribe({name,onReceive:x=>{
        revision++;
        const k=value(x),cmd=actions[k],send=armed && cmd;
        armed=k===neutral || (k===invalid && (initial || armed));
        initial=false;
        if(send)press(cmd);
    }});
    if(typeof proxy.subscribeToAvailability==='function')
        await proxy.subscribeToAvailability(on=>{if(on)baseline();else{revision++;initial=true;armed=false;}});
    await baseline();
}
module.exports={descriptor,center,confirm,observe,watch,listenCenter};
