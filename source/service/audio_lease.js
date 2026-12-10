'use strict';
const fs=require('fs'),path=require('path'),crypto=require('crypto');
const ident=require('./audio_identity');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const unwrap=(v,k)=>v && Object.prototype.hasOwnProperty.call(v,k)?v[k]:v;
const validID=id=>Number.isInteger(id) && id>=0;
const connected=s=>s===2 || s==='CS_CONNECTED';
const connecting=s=>s===1 || s==='CS_CONNECTING';
function ownRow(rows,id) {
    if(!Array.isArray(rows))return null;
    const row=require('./metadata_config').listedRoute(rows);
    return row && row.mainConnectionID===id && ![4,'CS_DISCONNECTED'].includes(row.connectionState) ? row : null;
}
function observe(opts,value){
    const g=opts.nativeGrant,rows=unwrap(value,'listOfMainConnections');
    const row=Array.isArray(rows) && require('./metadata_config').listedRoute(rows);
    // On unmute BMW can report CONNECTING again for its established route.
    // As with SUSPENDED, preserve continuity only
    // if this exact, unique route was already observed connected by this grant.
    const held=g && !g.revoked && g.seen && row && row.mainConnectionID===g.id &&
        opts.observedRoute===g.id && (connecting(row.connectionState) || [5,'CS_SUSPENDED'].includes(row.connectionState));
    const routeID=row && (connected(row.connectionState) || held) ? row.mainConnectionID : null;
    if(opts.observedRoute!==routeID || !Array.isArray(rows)){
        opts.routeRevision=(opts.routeRevision || 0)+1;opts.observedRoute=routeID;
    }
    if(!Array.isArray(rows)){if(g)g.revoked=true;opts.routeNotifications=false;return;}
    if(!g || g.revoked || held)return;
    const owned=ownRow(rows,g.id);
    if(owned && connected(owned.connectionState))g.seen=true;
    else if(g.seen || (owned && !connecting(owned.connectionState)))g.revoked=true;
}
function granted(a,id){
    if(!validID(id))return null;
    if(a.opts.nativeGrant)a.opts.nativeGrant.revoked=true;
    return a.opts.nativeGrant={id,seen:false,revoked:false};
}
function pin(opts,file){
    if(!opts.pinAudioHead || !ident.inCache(file,opts.cacheDir))return file;
    const rel=path.relative(opts.cacheDir,file);
    if(!/^(?:[A-Za-z0-9_-]{11}|vod-seek-[A-Za-z0-9]{6})\/audio(?:\.head)?\.m4a$/.test(rel) &&
            !/^live-[A-Za-z0-9]{6}\/w(?:0|[1-9][0-9]*)\/audio\.m4a$/.test(rel))return file;
    const stat=ident.fileStamp(file);
    if(!stat)throw Error('Звуковой фрагмент VK уже недоступен');
    const dir=path.join(opts.cacheDir,'.native-vk');
    try{fs.mkdirSync(dir,0o711);fs.chmodSync(dir,0o711);}catch(e){if(e.code!=='EEXIST')throw e;}
    const folder=fs.lstatSync(dir);
    if(!folder.isDirectory() || fs.realpathSync(dir)!==dir || (folder.mode&0o022) || folder.uid!==process.getuid())throw Error('Некорректный каталог аудиофрагментов VK');
    const dest=path.join(dir,crypto.randomBytes(16).toString('hex')+'.m4a');
    // link(2) atomically selects the current closed, completely published revision.
    // A subsequent rename by the producer cannot change this decoder pathname.
    fs.linkSync(file,dest);
    if(!ident.fileStamp(dest)){fs.unlinkSync(dest);throw Error('Некорректный звуковой фрагмент VK');}
    return dest;
}
function sweepPins(opts,active){
    if(!opts.pinAudioHead || !opts.cacheDir || (opts.nextPinSweep || 0)>Date.now())return;
    opts.nextPinSweep=Date.now()+3600000;
    const dir=path.join(opts.cacheDir,'.native-vk'),keep=new Set(active.filter(Boolean));
    if(opts.audioRetirements)for(const h of opts.audioRetirements.values()){
        keep.add(h.file);if(h.candidate)keep.add(h.candidate.file);
    }
    try{
        if(fs.realpathSync(dir)!==dir || !fs.lstatSync(dir).isDirectory())return;
        for(const name of fs.readdirSync(dir)){
            if(!/^[a-f0-9]{32}\.m4a$/.test(name))continue;
            const file=path.join(dir,name),st=fs.lstatSync(file);
            if(st.isFile() && !keep.has(file) && Date.now()-st.ctime.getTime()>86400000 && !ident.engineHasFile(file))unpin(opts,file);
        }
    }catch(e){/* No stale pins to clean on a new cache. */}
}
function unpin(opts,file){
    if(!file || !opts.cacheDir || path.dirname(file)!==path.join(opts.cacheDir,'.native-vk') ||
            !/^[a-f0-9]{32}\.m4a$/.test(path.basename(file)))return;
    function remove(){
        if(!fs.existsSync(file))return true;
        if(!ident.engineReleased(file))return false;
        try{fs.unlinkSync(file);return true;}catch(e){return e.code==='ENOENT';}
    }
    if(remove())return;
    const pending=opts.pendingPinCleanup || (opts.pendingPinCleanup=new Set());
    pending.add(file);
    if(opts.pinCleanupTimer)return;
    opts.pinCleanupTimer=setInterval(()=>{
        for(const candidate of pending){
            if(!fs.existsSync(candidate)){pending.delete(candidate);continue;}
            if(!ident.engineReleased(candidate))continue;
            try{fs.unlinkSync(candidate);pending.delete(candidate);}catch(e){/* retry */}
        }
        if(!pending.size){clearInterval(opts.pinCleanupTimer);opts.pinCleanupTimer=null;}
    },1000);
    opts.pinCleanupTimer.unref();
}
async function status(h,valid){
    const read=async(p,k)=>unwrap(await p.getValue(k,600),k);
    const rows=await read(h.cc,'listOfMainConnections');
    if(!Array.isArray(rows) || !valid())return 'unknown';
    if(!rows.some(r=>r && r.mainConnectionID===h.id && r.sourceID===1046 && r.sinkID===1024 &&
            ![4,'CS_DISCONNECTED'].includes(r.connectionState)))return 'gone';
    const row=ownRow(rows,h.id);
    if(!row || !connected(row.connectionState))return 'unknown';
    if(h.unusedGrant){
        const own=h.grant && h.grant.seen && !h.grant.revoked && h.opts.routeNotifications &&
            h.opts.nativeGrant===h.grant && valid();
        if(!own)return 'unknown';
        if(h.seekReservation && !await require('./idle_route').unusedSeekReservation(h,valid))return 'unknown';
        return valid()?'unused':'unknown';
    }
    const vals=await Promise.all([read(h.mp,'playerState'),read(h.mp,'currentItemMetadata'),read(h.mp,'currentItemPath').catch(()=>null)]);
    if(!valid())return 'unknown';
    const state=vals[0],files=[h.candidate,h].filter(x=>x && x.file);
    const foreignPath=ident.conflictsPath(vals[2],files);
    if(h.stopAcknowledged && (state!=='PLAYER_STATE_STOP' || foreignPath ||
            !Array.isArray(vals[1]) || !Array.isArray(vals[2])))h.stopAcknowledged=0;
    if(foreignPath)return 'unknown';
    if(h.stopAcknowledged && vals[1].some(r=>r && [16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) &&
            r.value && r.value.stringValue && !files.some(f=>ident.provesFile([r],f))))h.stopAcknowledged=0;
    if(h.rejected && state==='PLAYER_STATE_STOP' && h.grant && h.grant.seen && !h.grant.revoked &&
            h.opts.routeNotifications && h.opts.nativeGrant===h.grant && Array.isArray(vals[1]) && Array.isArray(vals[2]) &&
            !vals[1].some(r=>r && [16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) && r.value && r.value.stringValue &&
                !files.some(f=>ident.provesFile([r],f))) &&
            !vals[2].some(r=>r && typeof r.name==='string' && r.name && !files.some(f=>ident.exactPath([r],f.file))) &&
            await require('./metadata_config').route(h) && valid())return 'unused';
    for(const f of files){
        if(state==='PLAYER_STATE_PLAY' || state==='PLAYER_STATE_PAUSE'){
            // A subsequent PLAY after our STOP may belong to a different decoder.
            if((h.stopIssued || h.grant && h.grant.strictRelease) &&
                    (!ident.exactPath(vals[2],f.file) || !ident.engineHasFile(f.file,f.opened)))continue;
            if(await ident.identity(vals[1],f,state) && valid() && await require('./metadata_config').route(h) && valid()){
                h.played=true;return 'playing';
            }
        }
    }
    // After STOP there may be no media FD. Only a continuously observed grant issued
    // to this process can retire its own ID. A stale path alone never grants ownership.
    if(state==='PLAYER_STATE_STOP' && (h.played || h.stopIssued) && h.grant && h.grant.seen && !h.grant.revoked && h.opts.routeNotifications &&
            (files.some(f=>ident.exactPath(vals[2],f.file)) ||
                (h.stopAcknowledged && Date.now()-h.stopAcknowledged<=2500 && h.lastDisconnect && Array.isArray(vals[2]) && !vals[2].length &&
                 Array.isArray(vals[1]) && !vals[1].length)) && Array.isArray(vals[1]) &&
            !vals[1].some(r=>r && [16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) && r.value && r.value.stringValue &&
                !files.some(f=>ident.provesFile([r],f))) && await require('./metadata_config').route(h) && valid())return 'stopped';
    return 'unknown';
}
function close(opts,h){
    if(h.grant && h.grant.borrowed)return require('./idle_route').release(opts,h);
    const retire=require('./audio_retirement');
    h.unique=true;h.opts=opts;
    retire.remember(opts,h);
    const valid=()=>opts.audioRetirements.get(h.id)===h && (!h.grant || (!h.grant.revoked && opts.nativeGrant===h.grant));
    function finish(){
        if(opts.audioRetirements.get(h.id)===h)opts.audioRetirements.delete(h.id);
        unpin(opts,h.file);if(h.candidate)unpin(opts,h.candidate.file);
    }
    const begin=Date.now();
    let attempts=0;
    const run=async()=>{
        let restores=[];
        if(h.prepareRestore)restores=await Promise.race([h.prepareRestore,wait(100).then(()=>[])]);
        while(valid() && Date.now()-begin<9000){
            let state='unknown';
            try{state=await status(h,valid);}catch(e){/* retry a delayed getter */}
            if(!valid() || state==='gone'){finish();return true;}
            if(state==='unused' || state==='playing' || (state==='stopped' && (h.stopIssued || Date.now()-begin>=600))){
                h.controlStarted=true;
                const commands=[];
                if(restores && restores.length){
                    for(const send of restores)if(send)Promise.resolve(send()).catch(()=>{});
                    restores=[];
                }
                if(state==='playing' && (!h.lastStop || Date.now()-h.lastStop>650)){
                    h.lastStop=Date.now();h.stopIssued=true;
                    commands.push(h.mp.callMethod('sendButtonEvent',{button:'STOP',action:'PRESS'},1000).then(reply=>{
                        if(valid() && reply && reply.EntError==='OK')h.stopAcknowledged=Date.now();
                    }).catch(()=>{}));
                }
                if(valid() && (!h.lastDisconnect || Date.now()-h.lastDisconnect>450)){
                    h.lastDisconnect=Date.now();
                    commands.push(retire.disconnect(h));
                }
                await Promise.all(commands);
                if(commands.length)continue;
            }
            if(++attempts===4 && h.yieldClose)h.yieldClose();
            await wait(100);
        }
        if(!valid())finish();
        return !valid();
    };
    h.cleanupRunning=run().catch(e=>opts.log('audio close: '+e.message)).then(ok=>{
        if(!ok && opts.audioRetirements.get(h.id)===h){
            h.cleanupRunning=null;h.wakeClose=()=>close(opts,h);
        }
        return ok;
    });
    // Normal closes complete immediately. A delayed native open remains observed
    // after the UI is already closed, including when no subsequent track starts.
    return Promise.race([h.cleanupRunning,new Promise(resolve=>{h.yieldClose=resolve;})]);
}
module.exports={pin,unpin,sweepPins,observe,granted,close};
