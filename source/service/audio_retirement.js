'use strict';

const ident=require('./audio_identity');
const {provesFile,identity}=ident;
const metadata=require('./metadata_config');

function remember(opts,h){
    if(!opts.audioRetirements)opts.audioRetirements=new Map();
    // All Audio instances of this daemon share the same BMW player and endpoints.
    opts.audioRetirements.set(h.id,h);
    return h;
}
async function disconnect(h){
    if(h.grant && h.grant.borrowed)return;
    const own=h.opts && h.grant && h.grant.seen && !h.grant.revoked && h.opts.routeNotifications && h.opts.nativeGrant===h.grant;
    h.attempted=Date.now();
    try {
        const reply=await h.cc.callMethod('disconnect',{mainConnectionID:h.id},2500);
        h.accepted=!!reply && (reply.amError==='E_OK' || reply.amError===0);
        if(own && h.accepted)h.opts.drainingAudio={id:h.id,grant:h.grant,until:Date.now()+9000};
    }catch(e){h.accepted=false;}
}
async function guarded(h,current){
    const owner=h.recovery;
    const valid=()=>current() && (!owner || (owner.opts.routeNotifications && owner.revision===(owner.opts.routeRevision || 0)));
    const owns=async meta=>{
        if(owner){
            if(!valid())return false;
            const read=async k=>{const v=await h.mp.getValue(k,600);return v && v[k] || v;};
            const [state,folders]=await Promise.all([read('playerState'),read('currentItemPath')]);
            if(!['PLAYER_STATE_PLAY','PLAYER_STATE_PAUSE'].includes(state) || !ident.exactPath(folders,h.file) ||
                    ident.conflictsPath(folders,[h]) || !ident.engineHasFile(h.file,h.opened) || !Array.isArray(meta))return false;
            const names=meta.filter(r=>r && [16,'FILE_NAME'].includes(r.key) && r.value && r.value.stringValue);
            if(names.some(r=>!provesFile([r],h)))return false;
            for(const r of meta){
                if(!r || ![42,'DESCRIPTION'].includes(r.key) || !r.value || !r.value.stringValue)continue;
                const marker=r.value.stringValue;
                if(!ident.validMarker(marker) || (h.marker ? marker!==h.marker : !names.length))return false;
            }
            return await metadata.route(h) && valid() && ident.engineHasFile(h.file,h.opened);
        }
        if(provesFile(meta,h) || (h.candidate && provesFile(meta,h.candidate)))return true;
        if(!h.cacheDir || !current())return false;
        const key='playerState',v=await h.mp.getValue(key,600);
        const state=v && v[key] || v;
        if(!await identity(meta,h,state) && !(h.candidate && await identity(meta,h.candidate,state)))return false;
        return current() && await metadata.route(Object.assign({},h,{unique:true}));
    };
    await metadata.restore(h,owns,valid,()=>disconnect(h));
}
async function reconcile(opts,rows,current){
    if(!opts.audioRetirements)return;
    for(const [id,h] of opts.audioRetirements){
        if(h.cleanupRunning)continue;
        if(h.wakeClose){
            if(current()){const wake=h.wakeClose;h.wakeClose=null;wake().catch(()=>{});}
            continue;
        }
        const row=rows.find(r=>r && r.mainConnectionID===id);
        if(!row || row.sourceID!==1046 || row.sinkID!==1024){
            opts.audioRetirements.delete(id);
        }else if((!h.accepted || Date.now()-h.attempted>=1500) && row.connectionState!==4 && row.connectionState!=='CS_DISCONNECTED' && row.connectionState!==3 && row.connectionState!=='CS_DISCONNECTING' &&
                 (!h.attempted || Date.now()-h.attempted>=300) && current()){
            h.attempted=Date.now();
            await guarded(h,()=>current() && opts.audioRetirements.get(id)===h);
        }
    }
}
async function settle(opts,h){
    // An ACK retires the ID only once CommandControl no longer lists its route.
    // Keep the record for the next open if the limited stop-time check expires.
    const current=()=>opts.audioRetirements && opts.audioRetirements.get(h.id)===h;
    for(let n=0;n<5 && current();n++){
        try{
            const value=await h.cc.getValue('listOfMainConnections',600);
            const rows=Array.isArray(value)?value:value && value.listOfMainConnections;
            if(Array.isArray(rows) && current())await reconcile(opts,rows,current);
        }catch(e){return;}
        if(n<4 && current())await new Promise(resolve=>setTimeout(resolve,100));
    }
}
async function recover(a,rows,claim,current){
    const row=metadata.listedRoute(rows);
    if(!row || !a.opts.routeNotifications)return;
    const id=row.mainConnectionID;
    if(require('./idle_route').recorded(a.opts,id))return;
    if((row.connectionState!==2 && row.connectionState!=='CS_CONNECTED') ||
            (a.opts.audioRetirements && a.opts.audioRetirements.has(id)))return;
    const recovery={opts:a.opts,revision:a.opts.routeRevision || 0};
    const valid=()=>current() && claim.current() && a.opts.routeNotifications && recovery.revision===(a.opts.routeRevision || 0);
    try{
        const value=await a.mp.getValue('currentItemPath',600);
        const folders=Array.isArray(value)?value:value && value.currentItemPath;
        if(!Array.isArray(folders) || !valid())return;
        for(const r of folders){
            if(!r || typeof r.name!=='string')continue;
            const file=r.name.replace(/^file:\/\//,'');
            if(!ident.inCache(file,a.opts.cacheDir))continue;
            const opened=ident.fileStamp(file);
            if(!opened || !ident.engineHasFile(file,opened))continue;
            const prior=claim.candidates.find(f=>f.file===file);
            const h={id,file,opened,marker:prior && prior.marker,mp:a.mp,cc:a.cc,unique:true,cacheDir:a.opts.cacheDir,recovery};
            await guarded(h,valid);
            if(h.attempted)return remember(a.opts,h);
            return;
        }
    }catch(e){a.opts.log('previous VK route: '+e.message);}
}
module.exports={remember,disconnect,guarded,reconcile,recover,settle};
