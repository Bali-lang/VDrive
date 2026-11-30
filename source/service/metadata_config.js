'use strict';

const CONFIG='currentItemMetadataConfig';
const unwrap=(v,k)=>v && Object.prototype.hasOwnProperty.call(v,k)?v[k]:v;
const same=(a,b)=>Array.isArray(a) && Array.isArray(b) && a.length===b.length &&
    a.every((v,i)=>v===b[i]);
async function read(mp,key){return unwrap(await mp.getValue(key,600),key);}
function listedRoute(rows){
    const matching=rows.filter(r=>r && r.sourceID===1046 && r.sinkID===1024);
    const active=matching.filter(r=>r.connectionState!==4 && r.connectionState!=='CS_DISCONNECTED');
    const only=active.length ? active : matching;
    if(only.length!==1 || !Number.isInteger(only[0].mainConnectionID) || only[0].mainConnectionID<0)return null;
    const id=only[0].mainConnectionID;
    return rows.filter(r=>r && r.mainConnectionID===id).length===1 ? only[0] : null;
}
async function route(h,retry){
    const rows=await read(h.cc,'listOfMainConnections');
    if(!Array.isArray(rows))return false;
    if(h.unique && !listedRoute(rows))return false;
    const matches=rows.filter(r=>r && r.mainConnectionID===h.id);
    if(matches.length!==1 || matches[0].sourceID!==1046 || matches[0].sinkID!==1024)return false;
    const state=matches[0].connectionState;
    if(retry && retry() && (state===1 || state==='CS_CONNECTING')){
        await new Promise(resolve=>setTimeout(resolve,150));
        return retry() && route(h);
    }
    return state===2 || state==='CS_CONNECTED';
}
async function request(a,current){
    const h={id:a.connId,mp:a.mp,cc:a.cc};
    if(!Number.isInteger(h.id) || h.id<0)return;
    const valid=()=>a.connId===h.id && current();
    try {
        const old=await read(a.mp,CONFIG);
        if(!Array.isArray(old) || !old.every(v=>typeof v==='string' || Number.isInteger(v)))return;
        const keys=old.slice(), numeric=old.length>0 && old.every(Number.isInteger);
        for(const pair of [['FILE_NAME',16],['DESCRIPTION',42]]){
            if(!pair.some(v=>keys.includes(v)))keys.push(pair[numeric?1:0]);
        }
        if(keys.length===old.length || !valid() || !await route(h,valid) || !valid())return;
        if(!same(old,await read(h.mp,CONFIG)) || !valid())return;
        await h.mp.callMethod('setMetadataConfig',{newConfig:keys},600);
        if(same(keys,await read(h.mp,CONFIG)) && valid())a.metadataLease={old:old.slice(),keys:keys,id:h.id};
    }catch(e){a.opts.log('metadata config: '+e.message);}
}
async function restore(h,identity,current,disconnect){
    const lease=h.metadataLease;
    if((!lease && !disconnect) || (lease && lease.id!==h.id) || !current())return;
    try{
        const data=await Promise.all([route(h),read(h.mp,'currentItemMetadata'),lease?read(h.mp,CONFIG).catch(()=>null):null]);
        if(!data[0] || !await identity(data[1]) || !current())return;
        const restore=lease && same(lease.keys,data[2]) ?
            h.mp.callMethod('setMetadataConfig',{newConfig:lease.old},600) : null;
        await Promise.all([restore,disconnect && disconnect()]);
    }catch(e){/* The optional fields can remain enabled. */}
}
async function prepareRestore(h){
    const lease=h.metadataLease;
    if(!lease || lease.id!==h.id)return null;
    try{
        const now=await read(h.mp,CONFIG);
        return same(now,lease.keys)?()=>h.mp.callMethod('setMetadataConfig',{newConfig:lease.old},600):null;
    }catch(e){return null;}
}
module.exports={request,restore,route,listedRoute,prepareRestore};
