'use strict';
const fs=require('fs'),path=require('path');
const ident=require('./audio_identity'),routes=require('./metadata_config');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const denied=()=>Object.assign(new Error('BMW изменила состояние аудиоплеера'),{unownedRoute:true});
async function read(p,k){const v=await p.getValue(k,800);return v && v[k]!==undefined?v[k]:v;}
function connected(rows,id){
    const r=Array.isArray(rows) && routes.listedRoute(rows);
    return r && r.mainConnectionID===id && (r.connectionState===2 || r.connectionState==='CS_CONNECTED') &&
        !rows.some(other=>other && other!==r && (other.sinkID===1 || other.sinkID===1024) &&
            ![4,'CS_DISCONNECTED'].includes(other.connectionState));
}
const SMARTX_LOCK='/run/smartx/smartx_MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_p.lock';
function isSmartxLock(name,st){
    if(name!==SMARTX_LOCK || !st.isFile() || st.size!==4)return false;
    const lock=fs.lstatSync(SMARTX_LOCK);
    return lock.isFile() && lock.size===4 && lock.dev===st.dev && lock.ino===st.ino;
}
function quiescent(old){
    try{
        const ps=fs.readdirSync('/proc').filter(n=>{
            if(!/^\d+$/.test(n))return false;
            try{return fs.readFileSync('/proc/'+n+'/comm','utf8').trim()==='mediaengine';}catch(e){return false;}
        });
        if(ps.length!==1)return false;
        const dir='/proc/'+ps[0]+'/fd/';
        for(const n of fs.readdirSync(dir)){
            const fd=dir+n,st=fs.statSync(fd);
            if(!st.isFile())continue;
            const name=fs.readlinkSync(fd);
            if(name==='/dlt_message_queue.'+ps[0] || isSmartxLock(name,st))continue;
            if(old && old.opened && (name===old.file || name===old.file+' (deleted)') &&
                    st.ino===old.opened.ino && st.dev===old.opened.dev)continue;
            return false;
        }
        return true;
    }catch(e){return false;}
}
async function snapshot(a){
    const p=a.mp;
    const get=async(proxy,k)=>{
        try{return await read(proxy,k);}
        catch(e){if(a.onSnapshotReadError)a.onSnapshotReadError(k);throw e;}
    };
    let clockAt;
    const [rows,state,folders,time,meta]=await Promise.all([get(a.cc,'listOfMainConnections'),get(p,'playerState'),
        get(p,'currentItemPath'),get(p,'currentItemTime').then(t=>{clockAt=Date.now();return t;}),get(p,'currentItemMetadata')]);
    return {rows,state,folders,time,meta,clockAt};
}
function texts(meta){return meta.filter(r=>r && r.value && typeof r.value.stringValue==='string' && r.value.stringValue.length);}
function ownFile(s,h){
    return connected(s.rows,h.id) && Array.isArray(s.folders) &&
        !ident.conflictsPath(s.folders,[h]) && Array.isArray(s.meta) &&
        !texts(s.meta).some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) && !ident.provesFile([r],h)) &&
        (ident.exactPath(s.folders,h.file) || ident.provesFile(s.meta,h)) &&
        ident.engineHasFile(h.file,h.opened);
}
function own(s,h){
    return ['PLAYER_STATE_PLAY','PLAYER_STATE_PAUSE'].includes(s.state) && ownFile(s,h);
}
// Observed on the user's MGU: a previously confirmed private file remains
// open while STOP clears its clock to 0/1. This is a continuation receipt,
// never evidence that an arbitrary stopped player belongs to the app.
function retainedStopped(opts,h,s){
    const g=h.grant,t=s.time;
    return !!(h.samePlayback || h.foregroundSwitch || h.nativeSelection) &&
        g && opts.nativeGrant===g && opts.routeNotifications && !g.revoked && g.seen &&
        g.id===h.id && g.lastPlayingFile===h.file &&
        s.state==='PLAYER_STATE_STOP' && t && t.elapsed===0 && [0,1].includes(t.total) && ownFile(s,h);
}
// STOP is not a general ownership state. A fresh, acknowledged seek open can
// nevertheless retain STOP until PLAY. Admit only a new exact inode at 0:00;
// the preceding decoder's path or inode never earns this right.
function stoppedOpen(s,h,previous){
    const ack=h.openAck,old=previous && previous.opened,stamp=h.opened;
    return h.allowStoppedOpen && ack && ack.file===h.file && Number.isFinite(ack.at) &&
        Date.now()-ack.at>=0 && Date.now()-ack.at<20000 &&
        ident.inCache(h.file,h.cacheDir) && stamp && (!previous || previous.file!==h.file) &&
        (h.sameInodeRestart || !old || old.dev!==stamp.dev || old.ino!==stamp.ino) &&
        s.state==='PLAYER_STATE_STOP' && s.time && s.time.elapsed===0 &&
        Number.isFinite(s.time.total) && s.time.total>=0 && ownFile(s,h);
}
function idle(s,id,old,foreground){
    if(!connected(s.rows,id) || s.state!=='PLAYER_STATE_STOP' || !Array.isArray(s.folders) || !Array.isArray(s.meta) || !s.time)return false;
    const meaningful=texts(s.meta);
    if(!s.folders.length && s.time.elapsed===0 && (s.time.total===0 || foreground && s.time.total===1) && !meaningful.length)return quiescent();
    return old && ident.exactPath(s.folders,old.file) && !ident.conflictsPath(s.folders,[old]) &&
        !meaningful.some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) && !ident.provesFile([r],old)) && quiescent(old);
}
// A cancelled seek reserved a route but never requested its new file. Another
// app may have started on the same shared ID in the meantime. Re-read the
// native player and permit cleanup only while it is still provably idle or
// stopped on the seek's previous exact private file, with no foreign engine FD.
async function unusedSeekReservation(h,current){
    const s=await snapshot(h);
    return current() && idle(s,h.id,h.seekReservation && h.seekReservation.previous,true);
}
// Capture continuity of the existing MP40 track without treating it as ours.
function previousTrack(s,id,selected,cacheDir,opts){
    if(!connected(s.rows,id) || !['PLAYER_STATE_PLAY','PLAYER_STATE_PAUSE'].includes(s.state) ||
            !Array.isArray(s.folders) || !Array.isArray(s.meta) || !s.time ||
            !Number.isFinite(s.time.elapsed) || s.time.elapsed<0 || !Number.isFinite(s.time.total))return null;
    const paths=s.folders.map(r=>r && r.name).filter(n=>typeof n==='string' && n.length);
    const file=paths.length?paths[paths.length-1].replace(/^file:\/\//,''):null;
    const meta=texts(s.meta);
    const filenames=meta.filter(r=>[16,'FILE_NAME'].includes(r.key)).map(r=>r.value.stringValue.replace(/^file:\/\//,''));
    if(filenames.some(n=>n!==file))return null;
    if(file && ident.conflictsPath(s.folders,[{file}]))return null;
    let opened=file && path.isAbsolute(file)?ident.fileStamp(file):null;
    if(!opened && cacheDir && file && ident.inCache(file,cacheDir) && (filenames.includes(file) || meta.some(r=>
            [42,'DESCRIPTION'].includes(r.key) && ident.validMarker(r.value.stringValue))) &&
            /^live-[A-Za-z0-9]{6}\/w(?:0|[1-9][0-9]*)\/audio\.m4a$/.test(path.relative(cacheDir,file)))
        opened=ident.deletedPlaybackStamp(file);
    if(!opened && opts && file && ident.inCache(file,cacheDir) && recorded(opts,id,false) &&
            /^(?:[A-Za-z0-9_-]{11}|vod-seek-[A-Za-z0-9]{6})\/audio\.m4a$/.test(path.relative(cacheDir,file))){
        // Compatibility with a full file unlinked by an earlier version. This
        // witnesses the old track for a foreground replacement, never STOP or
        // ownership of an arbitrary existing BMW connection.
        const deleted=ident.deletedPlaybackStamp(file,true);
        const marker=deleted && ident.deletedControlMarker(deleted);
        if(marker && !meta.some(r=>[42,'DESCRIPTION'].includes(r.key) && r.value.stringValue!==marker))opened=deleted;
    }
    const held=opened && ident.engineHasFile(file,opened);
    const stream=file && /^https?:\/\//i.test(file);
    const identity=meta.filter(r=>['TITLE','ARTIST','FILE_NAME',16,'DESCRIPTION',42].includes(r.key)).map(r=>[r.key,r.value.stringValue]);
    if(!held && !stream && !(selected && (file || identity.length)))return null;
    return {file,opened:held?opened:null,key:JSON.stringify([paths,identity,s.time.total,s.state]),at:Date.now(),elapsed:s.time.elapsed};
}
// Never disconnect a pre-existing transport, including after the daemon restarts.
function record(opts,id){
    const destination=path.join(opts.stateDir,'borrowed-audio-route.json'),temp=destination+'.'+process.pid;
    const boot=fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
    if(!/^[a-f0-9-]{36}$/.test(boot))throw denied();
    const data={boot,id};
    try{fs.writeFileSync(temp,JSON.stringify(data),{mode:0o600});fs.renameSync(temp,destination);}
    finally{try{fs.unlinkSync(temp);}catch(e){}}
}
function recorded(opts,id,uncertain=true){
    if(!opts.stateDir)return false;
    try{const d=JSON.parse(fs.readFileSync(path.join(opts.stateDir,'borrowed-audio-route.json'),'utf8'));
        return d.id===id && d.boot===fs.readFileSync('/proc/sys/kernel/random/boot_id','utf8').trim();
    }catch(e){return uncertain && e.code!=='ENOENT';}
}
// Native path/metadata notifications need not arrive in the same order as the
// getters and the file open. Only recently displaced *confirmed* files
// may be checked as a delayed echo. Any other conflicting event revokes at once.
function committed(g,h,previous){
    const now=Date.now(),old=g.displaced || [];
    g.displaced=old.filter(f=>now-f.at<30000 && f.file!==h.file && (!previous || f.file!==previous.file));
    if(previous && previous.file!==h.file && previous.opened)
        g.displaced=g.displaced.slice(-7).concat({file:previous.file,opened:previous.opened,at:now});
    g.last=h;g.pending=g.previous=null;g.lastPlayingFile=h.file;
}
function checkDisplaced(opts,g,reported){
    const last=g.last;
    const heldOld=f=>![g.last,g.pending].some(now=>now && now.file===f.file) && ident.engineHasFile(f.file,f.opened);
    if(!last || !last.mp || !last.cc || reported.some(heldOld)){
        g.revoked=true;return;
    }
    if(g.fileCheck){
        for(const f of reported)g.echoFiles.set(f.file,f);
        g.checkAgain=true;return;
    }
    g.echoFiles=new Map(reported.map(f=>[f.file,f]));
    g.fileCheck=(async()=>{
        do{
            g.checkAgain=false;
            const before=g.last,candidate=g.pending;
            const s=await snapshot(last);
            // Our acknowledged replacement may commit while these GETs are
            // outstanding. Retry across that boundary; never infer who is
            // playing from a stale getter or from a retired pathname alone.
            if(g.last!==before && candidate && g.last && g.last.file===candidate.file && valid(opts,g)){
                g.checkAgain=true;continue;
            }
            const owners=[g.last,g.pending].filter(Boolean);
            if(!valid(opts,g) || g.closed || Array.from(g.echoFiles.values()).some(heldOld) ||
                    !owners.some(f=>own(s,Object.assign({id:last.id},f)))){
                g.revoked=true;break;
            }
        }while(g.checkAgain);
    })().catch(()=>{g.revoked=true;}).then(()=>{g.fileCheck=null;g.echoFiles=null;});
}
async function settled(g){
    while(g && g.fileCheck)await g.fileCheck;
    return !g || !g.revoked;
}
// A queued PLAY can arrive after our acknowledged STOP. Only the live
// holder may verify an echo; an actual playing or different file cancels it.
function checkStoppedSeek(opts,h){
    h.stateRevision=(h.stateRevision||0)+1;
    if(h.stateCheck)return;
    const current=()=>opts.stoppedAudioHolder===h && opts.nativeGrant===h.grant && !h.grant.revoked && !h.cancelled &&
        opts.routeNotifications && h.routeRevision===(opts.routeRevision||0);
    h.stateCheck=(async()=>{
        let revision;
        do{
            revision=h.stateRevision;
            if(!current())return;
            const s=await snapshot(h);
            if(!current())return;
            if(!ownFile(s,h) ||
                !['PLAYER_STATE_PAUSE','PLAYER_STATE_STOP'].includes(s.state)){h.cancelled=true;return;}
        }while(revision!==h.stateRevision);
    })().catch(()=>{if(current())h.cancelled=true;}).then(()=>{h.stateCheck=null;});
}
function observe(opts,k,value){
    const g=opts.nativeGrant;
    const v=value && value[k]!==undefined ? value[k] : value;
    if(k==='currentItemPath' && opts.observePlaybackPath)opts.observePlaybackPath(v);
    const stopped=opts.stoppedAudioHolder;
    if(stopped && (k==='currentItemPath' && ident.conflictsPath(v,[stopped]) ||
            k==='currentItemMetadata' && Array.isArray(v) && texts(v).some(r=>
                [16,'FILE_NAME'].includes(r.key) && !ident.provesFile([r],stopped)) ||
            k==='playerState' && stopped.stopObserved && v==='PLAYER_STATE_PLAY')){
        if(k==='playerState' && stopped.samePlayback && stopped.seekItem && stopped.grant===g)checkStoppedSeek(opts,stopped);
        else stopped.cancelled=true;
    }
    const end=g && g.liveEnd;
    if(end && end.releasedForChoice && k==='playerState' && v==='PLAYER_STATE_PLAY')end.lost=true;
    if(end && (k==='currentItemPath' && ident.conflictsPath(v,[end]) || k==='currentItemMetadata' &&
            Array.isArray(v) && texts(v).some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) &&
                !ident.provesFile([r],end))))end.lost=true;
    if(!g || !g.borrowed || g.revoked)return;
    const files=[g.last,g.pending,g.previous].filter(Boolean);
    if(k==='playerState' && g.closed && ['PLAYER_STATE_PLAY','PLAYER_STATE_PAUSE'].includes(v))g.revoked=true;
    const conflicts=allowed=>k==='currentItemPath' && ident.conflictsPath(v,allowed) ||
        k==='currentItemMetadata' && Array.isArray(v) && texts(v).some(r=>[16,'FILE_NAME'].includes(r.key) &&
            !allowed.some(f=>ident.provesFile([r],f)));
    if(!conflicts(files))return;
    const recent=(g.displaced || []).filter(f=>Date.now()-f.at<30000 && (k==='currentItemPath' ?
        ident.exactPath(v,f.file) : texts(v).some(r=>[16,'FILE_NAME'].includes(r.key) && ident.provesFile([r],f))));
    if(!g.closed && recent.length && !conflicts(files.concat(recent)))checkDisplaced(opts,g,recent);
    else g.revoked=true;
}
function valid(opts,g){return opts.routeNotifications && !g.revoked && g.revision===(opts.routeRevision||0) && opts.nativeGrant===g;}
// RideTube recreates the native connection after STOP: an acknowledged
// playFile on the stopped decoder can otherwise retain its preceding file.
// Renew a borrowed transport only for a current explicit seek whose exact
// file/FD was proved before our own acknowledged and observed STOP.
async function resetSeekRoute(a,id,current){
    const opts=a.opts,startup=a.seekStartup,g=opts.nativeGrant;
    const receipt=g && g.closedReceipt,previous=startup && startup.previous;
    if(!startup || !g || !g.borrowed || !g.closed || g.seekReset || opts.borrowClosing ||
            !receipt || !previous || receipt.id!==id || g.id!==id ||
            g.lastPlayingFile!==receipt.file || receipt.file!==previous.file ||
            !receipt.opened || receipt.opened.file!==receipt.file || !previous.opened ||
            receipt.opened.dev!==previous.opened.dev || receipt.opened.ino!==previous.opened.ino ||
            receipt.mp!==a.mp || receipt.cc!==a.cc)return false;
    const revision=opts.routeRevision||0,session=opts.idleSession;
    const intact=()=>current() && a.seekStartup===startup && startup.current() &&
        opts.idleSession===session && session && session.foreground() && valid(opts,g) &&
        g.closed && g.closedReceipt===receipt && !g.seekReset && receipt.revision===revision &&
        revision===(opts.routeRevision||0);
    const stopped=s=>s.state==='PLAYER_STATE_STOP' && connected(s.rows,id) &&
        Array.isArray(s.meta) && Array.isArray(s.folders) && ident.exactPath(s.folders,receipt.file) &&
        !ident.conflictsPath(s.folders,[receipt]) &&
        !texts(s.meta).some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) && !ident.provesFile([r],receipt)) &&
        s.time && Number.isFinite(s.time.elapsed) && s.time.elapsed>=0 && Number.isFinite(s.time.total) &&
        s.time.total>=s.time.elapsed && (s.time.total<=1 || s.time.total===receipt.total) && quiescent(receipt);
    if(!intact() || !await settled(g) || !intact())return false;
    const first=await snapshot(receipt);
    if(!intact() || !stopped(first))return false;
    await wait(75);
    const last=await snapshot(receipt);
    if(!intact() || !stopped(last) || first.time.elapsed!==last.time.elapsed || first.time.total!==last.time.total)return false;
    const note=(rows,reason)=>{if(startup.onRoute)startup.onRoute(rows,id,false,reason);};
    const failure=()=>Object.assign(new Error('BMW не подтвердила закрытие прежнего звука перед перемоткой'),{seekRouteNotReady:true});
    // Publish the drain before dispatch. A replacement Audio instance must not
    // open on an ID while this disconnect can still complete asynchronously.
    const drain={id,grant:g,seek:true,until:Date.now()+9000};
    if(!intact())return false;
    g.seekReset=drain;opts.drainingAudio=drain;
    note(last.rows,'retiring-route');
    if(!current() || a.seekStartup!==startup || !startup.current() || !valid(opts,g) ||
            g.closedReceipt!==receipt || revision!==(opts.routeRevision||0)){
        if(opts.drainingAudio===drain)opts.drainingAudio=null;
        if(g.seekReset===drain)g.seekReset=null;
        return false;
    }
    let reply;
    try{reply=await a.cc.callMethod('disconnect',{mainConnectionID:id},2500);}
    catch(e){note(undefined,'retire-unavailable');throw failure();}
    if(!reply || !['E_OK',0].includes(reply.amError)){note(undefined,'retire-refused');throw failure();}
    const until=Date.now()+5000;
    while(Date.now()<until){
        // Expected DISCONNECT notifications revoke the outgoing grant. Only
        // passive reads follow its dispatch; never retry that ID or send STOP.
        if(a.seekStartup!==startup || !startup.current() || opts.idleSession!==session || !session.foreground())return true;
        if(opts.nativeGrant!==g){note(undefined,'route-changed');throw failure();}
        let rows;
        try{rows=await read(a.cc,'listOfMainConnections');}
        catch(e){if(startup.onRouteReadError)startup.onRouteReadError();note(undefined,'retire-unavailable');throw failure();}
        if(a.seekStartup!==startup || !startup.current() || opts.idleSession!==session || !session.foreground())return true;
        if(opts.nativeGrant!==g){note(rows,'route-changed');throw failure();}
        if(!Array.isArray(rows)){note(undefined,'retire-unavailable');throw failure();}
        const found=rows.filter(r=>r && r.mainConnectionID===id);
        if(!found.length || found.length===1 && found[0].sourceID===1046 && found[0].sinkID===1024 &&
                [4,'CS_DISCONNECTED'].includes(found[0].connectionState)){
            if(opts.drainingAudio===drain)opts.drainingAudio=null;
            g.revoked=true;note(rows,'route-retired');return true;
        }
        if(found.length!==1 || found[0].sourceID!==1046 || found[0].sinkID!==1024 ||
                opts.nativeGrant!==g){note(rows,'route-changed');throw failure();}
        await wait(75);
    }
    note(undefined,'retire-timeout');throw failure();
}
// Recover a completed private file, or a recorded private STOP, on explicit selection.
async function recoverPrivate(a,id,current,focus){
    const opts=a.opts,session=opts.idleSession,grant=opts.nativeGrant,revision=opts.routeRevision||0;
    if(!opts.closeBorrowedOwned || !focus || typeof focus.sameFocus!=='function' || typeof focus.primary!=='function' ||
            focus!==session || focus.privateReset ||
            opts.borrowClosing)return false;
    const intact=()=>current() && opts.idleSession===focus && focus.primary() && focus.foreground() &&
        focus.sameFocus() && ['selected','unavailable'].includes(focus.selection) &&
        opts.nativeGrant===grant && revision===(opts.routeRevision||0);
    const readPrivate=s=>{
        const completed=completedPin(opts,s,id);
        if(completed)return completed;
        if(!recorded(opts,id,false) || s.state!=='PLAYER_STATE_STOP' || !connected(s.rows,id) || !Array.isArray(s.folders) ||
                !Array.isArray(s.meta) || !s.time || !Number.isFinite(s.time.elapsed) || s.time.elapsed<0 ||
                !Number.isFinite(s.time.total) || s.time.total<s.time.elapsed)return null;
        const names=s.folders.map(x=>x && typeof x.name==='string'?x.name.replace(/^file:\/\//,''):null).filter(Boolean);
        const file=names[names.length-1],dir=path.join(opts.cacheDir,'.native-vk');
        if(!file || !ident.inCache(file,opts.cacheDir) || path.dirname(file)!==dir)return null;
        try{const st=fs.lstatSync(dir);if(!st.isDirectory() || st.uid!==process.getuid() ||
            st.mode&0o022 || fs.realpathSync(dir)!==dir)return null;}catch(e){return null;}
        const marker=texts(s.meta).filter(r=>[42,'DESCRIPTION'].includes(r.key)).map(r=>r.value.stringValue).find(ident.validMarker);
        const h={id,file,opened:ident.fileStamp(file),marker};
        if(ident.conflictsPath(s.folders,[h]) || texts(s.meta).some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) &&
                !ident.provesFile([r],h)) || !quiescent(h))return null;
        return h;
    };
    if(!intact())return false;
    const first=await snapshot(a),h=readPrivate(first);
    if(!h || !intact())return false;
    await wait(75);
    const last=await snapshot(a),again=readPrivate(last);
    if(!again || !intact() || again.file!==h.file || first.state!==last.state ||
            first.time.elapsed!==last.time.elapsed || first.time.total!==last.time.total)return false;
    if(h.completed && (!again.completed || again.marker!==h.marker ||
            again.opened.ino!==h.opened.ino || again.opened.dev!==h.opened.dev))return false;
    const done=await require('./native_retire').close(opts,{id,cc:a.cc,grant,role:'explicit-private-recovery'},intact,last.rows);
    if(!done)return false;
    // A native read can show removal before the subscription delivers it.
    // Wait for that event before a new grant can observe the old disconnect.
    if(h.completed){
        const deadline=Date.now()+2500;
        const selected=()=>opts.idleSession===focus && focus.primary() && focus.foreground();
        while(opts.observedRoute===id && selected() && Date.now()<deadline)await wait(25);
        if(opts.observedRoute===id || !selected())throw denied();
    }
    focus.privateReset=Object.assign({},h,{retired:true});
    return true;
}
async function open(a,id,source,current,session,marker,focus){
    const opts=a.opts,revision=opts.routeRevision||0,prior=opts.nativeGrant;
    if(!session || opts.borrowClosing || !opts.routeNotifications)return false;
    const old=prior && prior.borrowed && valid(opts,prior) && prior.last && prior.last.id===id ? prior.last:null;
    const sealed=session.sealed;
    const retry=sealed && sealed.grant===prior && valid(opts,prior) && sealed.id===id &&
        path.dirname(path.dirname(source))===sealed.dir && /^w[0-9]+$/.test(path.basename(path.dirname(source))) &&
        path.basename(source)==='audio.m4a';
    if(!focus && retry && sealed.foreign)focus=session;
    const first=(!session.spent || retry) && session.foreground();
    const authorized=()=>current() && opts.idleSession===session &&
        ((first && session.foreground()) || (old && session.confirmed && old.session===session));
    const intact=()=>authorized() && opts.routeNotifications && revision===(opts.routeRevision||0);
    if(!intact())return false;
    let recovered=null,previous=null,terminal=null;
    const taking=()=>focus===session && first && (!retry || sealed.foreign) && focus.primary() && focus.foreground() &&
        ['selected','unavailable'].includes(focus.selection);
    function stableTrack(s){
        if(!taking())return false;
        const now=previousTrack(s,id,focus.selection==='selected',opts.cacheDir,opts);
        if(!now)return false;
        if(!focus.previousTrack)focus.previousTrack=now;
        const from=focus.previousTrack;
        if(now.key!==from.key || (!!from.opened!==!!now.opened) ||
            (from.opened && (from.opened.ino!==now.opened.ino || from.opened.dev!==now.opened.dev)) ||
            now.elapsed<from.elapsed || now.elapsed-from.elapsed>Date.now()-from.at+1500)return false;
        previous=now;return true;
    }
    const check=async()=>{
        const s=await snapshot(a);
        if(!intact())return false;
        if(terminal || (taking() && !previous && !focus.previousTrack)){
            const finished=terminalPin(opts,s,id);
            if(terminal)return !!finished && terminal.opened.dev===finished.opened.dev &&
                terminal.opened.ino===finished.opened.ino && terminal.file===finished.file &&
                terminal.total===finished.total && terminal.marker===finished.marker;
            if(finished){terminal=finished;return true;}
        }
        const resetOld=taking() && focus.privateReset && focus.privateReset.retired ? focus.privateReset : null;
        if(!previous && idle(s,id,old || resetOld,first && session.foreground()))return true;
        // A normal seek restart released this borrowed file into confirmed
        // PAUSE. Reopening that exact still-held file's route is continuation,
        // scoped to the current seek; it never claims an unrelated player.
        if(a.seekStartup && a.seekStartup.current() && old && prior.closed &&
                s.state==='PLAYER_STATE_PAUSE' && own(s,old))return true;
        // An earlier daemon may have died while its file was still decoding on
        // this borrowed transport. Require the actual file, FD and route again.
        if(!first || !recorded(opts,id,false) || !Array.isArray(s.folders))return stableTrack(s);
        if(!recovered)for(const r of s.folders){
            const f=r && typeof r.name==='string' && r.name.replace(/^file:\/\//,'');
            if(!ident.inCache(f,opts.cacheDir))continue;
            const opened=ident.fileStamp(f) || ident.deletedPinStamp(f,opts.cacheDir);
            if(opened){recovered={id,file:f,opened};break;}
        }
        return (recovered && own(s,recovered)) || stableTrack(s);
    };
    if(!await check())return false;
    await wait(120);
    if(!await check())return false;
    if(first && session.spent && !(retry && session.sealed===sealed))return false;
    session.sealed=null;
    session.spent=true;
    if(!terminal){
        const reply=await a.cc.callMethod('connect',{sourceID:1046,sinkID:1024},1200);
        if(!reply || !['E_ALREADY_EXISTS','E_OK'].includes(reply.amError) || !intact())throw denied();
        const returned=reply.mainConnectionID;
        if(reply.amError==='E_OK' ? returned!==id :
                returned!==undefined && returned!==null && returned!==0 && returned!==id)throw denied();
    }
    if(focus && (await focus.askFocus(true)!==focus.selection || !intact()))throw denied();
    if(!await check() || (focus && !focus.sameFocus()))throw denied();
    const lease=require('./audio_lease');
    record(opts,id);
    if(opts.selectNativeFile)source=opts.selectNativeFile(source);
    const file=lease.pin(opts,source),opened=ident.fileStamp(file);
    if(!opened || !intact()){lease.unpin(opts,file);throw denied();}
    const g=lease.granted(a,id);g.borrowed=true;g.seen=true;g.revision=revision;
    const h={id,file,opened,marker,grant:g,mp:a.mp,cc:a.cc,cacheDir:opts.cacheDir,session};
    g.pending=h;g.previous=terminal||old||recovered||previous||
        (taking() && focus.privateReset && focus.privateReset.retired ? focus.privateReset:null);
    const pending=a.seekStartup,seek=!!(pending && pending.current());
    const result=reason=>{if(seek && pending.onBorrowedResult)pending.onBorrowedResult(reason);};
    const openFailure=()=>Object.assign(new Error('Ошибка команды открытия звука после перемотки'),{seekOpenFailed:true});
    let ack=false,sealedFallback=false;
    try{
        if(a.beforePlayFile && !await a.beforePlayFile(()=>intact() && valid(opts,g)))throw denied();
        let reply;
        try{reply=await a.mp.callMethod('playFile',{path:file,languageCode:7695972},5000);}
        catch(e){result('open-error');throw seek?openFailure():e;}
        if(reply && reply.EntError==='ITEM_UNPLAYABLE' && path.basename(source)==='index.m3u8' &&
                first && !retry && intact() && valid(opts,g) && session.foreground()){
            sealedFallback=true;g.pending=null;g.closed=!previous;
            session.sealed={id,dir:path.dirname(source),grant:g,foreign:!!previous};
            throw Object.assign(denied(),{sealedFallback:true});
        }
        if(!reply || reply.EntError!=='OK'){result('open-rejected');throw seek?openFailure():denied();}
        ack=true;
        h.openAck={file,at:Date.now()};
        if(seek)h.onSnapshotReadError=pending.onBorrowedReadError;
        h.allowStoppedOpen=!!(pending && pending.current());
        const until=Date.now()+(pending && pending.current()?15000:3500);
        while(intact() && valid(opts,g) && Date.now()<until){
            let s;
            try{s=await snapshot(h);}catch(e){result('read-error');throw e;}
            if(seek && pending.onBorrowedSnapshot)pending.onBorrowedSnapshot(s,h,g.previous,!!connected(s.rows,id));
            if(!intact() || !valid(opts,g)){result('cancelled');break;}
            if(own(s,h) || stoppedOpen(s,h,g.previous)){
                result(s.state==='PLAYER_STATE_STOP'?'new-stopped-file':'confirmed');
                a.connId=id;a.grant=g;a.activeFile=a.requestedFile=file;a.opened=a.requestedStamp=opened;
                a.fileRequested=true;a.openRejected=false;a.activeMarker=a.requestedMarker=marker;
                a.firstOpenAck=h.openAck;
                const previous=g.previous;
                h.total=s.time && s.time.total;g.lastPlayingFile=file;g.last=h;g.pending=g.previous=null;session.confirmed=true;
                if(previous && previous.file!==file)lease.unpin(opts,previous.file);
                return true;
            }
            if(!connected(s.rows,id)){result('route');break;}
            if(seek && (!Array.isArray(s.folders) || !Array.isArray(s.meta))){result('unavailable-identity');break;}
            if(ident.conflictsPath(s.folders,[h,g.previous].filter(Boolean))){result('foreign-path');break;}
            if(seek && texts(s.meta).some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) &&
                    ![h,g.previous].filter(Boolean).some(f=>ident.provesFile([r],f)))){
                result('foreign-metadata');break;
            }
            result('waiting-identity');
            await wait(75);
        }
        if(seek && intact() && valid(opts,g)){
            if(Date.now()>=until)result('timeout');
            throw Object.assign(new Error('BMW не подтвердила открытие звука после перемотки'),{seekOpenFailed:true});
        }
        result('cancelled');
        throw denied();
    }catch(e){throw sealedFallback || a.seekStartup && (e.seekOpenFailed || e.unownedRoute)?e:denied();}
    finally{
        if(a.grant!==g){
            if(ack){h.ack=true;release(opts,h).catch(()=>{});}
            else{if(!sealedFallback)g.revoked=true;lease.unpin(opts,file);}
        }
    }
}
async function confirm(a,h,g){
    const end=Date.now()+3500;
    while(valid(a.opts,g) && Date.now()<end){
        const s=await snapshot(a);
        if(!valid(a.opts,g) || !connected(s.rows,h.id))break;
        if(own(s,h)){h.total=s.time && s.time.total;h.mp=a.mp;h.cc=a.cc;committed(g,h,g.last);return;}
        await wait(75);
    }
    throw denied();
}
async function authorize(a,replay,positionCurrent){
    const g=a.grant,h={id:a.connId,file:a.activeFile,opened:a.opened,marker:a.activeMarker};
    const until=Date.now()+900;
    for(;;){
        if(!g || !await settled(g) || !valid(a.opts,g) || (positionCurrent && !positionCurrent()))throw denied();
        const s=await snapshot(a);
        if(!await settled(g) || !valid(a.opts,g) || (positionCurrent && !positionCurrent()))throw denied();
        if(own(s,h) || (replay && g.lastPlayingFile===h.file && idle(s,h.id,h)))return;
        if(ident.conflictsPath(s.folders,[h]) || (['PLAYER_STATE_PLAY','PLAYER_STATE_PAUSE'].includes(s.state) &&
                !ident.engineHasFile(h.file,h.opened)))g.revoked=true;
        // Some MP40 implementations return STOP between two valid reads of
        // the same open file. Wait for a fresh PLAY/PAUSE before issuing setTime.
        if(!positionCurrent || g.revoked || Date.now()>=until || s.state!=='PLAYER_STATE_STOP' ||
                !connected(s.rows,h.id) || !ident.exactPath(s.folders,h.file) ||
                !ident.engineHasFile(h.file,h.opened) || !Array.isArray(s.meta) ||
                texts(s.meta).some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) && !ident.provesFile([r],h)))throw denied();
        await wait(75);
    }
}
async function stopped(a){
    const g=a.grant,h=g && g.last;
    if(!h || h.file!==a.activeFile || !valid(a.opts,g))throw denied();
    const s=await snapshot(a);
    if(!valid(a.opts,g) || !connected(s.rows,a.connId) || s.state!=='PLAYER_STATE_STOP' ||
            !Array.isArray(s.folders) || !Array.isArray(s.meta) || ident.conflictsPath(s.folders,[h]) ||
            texts(s.meta).some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) && !ident.provesFile([r],h)))throw denied();
    if(ident.exactPath(s.folders,h.file))return;
    const t=s.time;
    if(s.folders.length || !t || !(h.total>0) || t.total!==h.total ||
            t.elapsed<t.total-150 || t.elapsed>t.total || !quiescent(h))throw denied();
}
// An untagged STOP can be a seek, a released prefix or another MP40 source.
// Match a near-end tick from this full file with its current terminal clock.
async function vodEnded(a,clock,current){
    const g=a.grant,h={id:a.connId,file:a.activeFile,opened:a.opened,marker:a.activeMarker};
    const intact=()=>current() && clock && clock.grant===g && clock.file===h.file && clock.total>1 &&
        a.grant===g && a.activeFile===h.file && g && !g.revoked && g.seen && g.lastPlayingFile===h.file &&
        a.opts.nativeGrant===g && a.opts.routeNotifications && (a.opts.routeRevision||0)===clock.route;
    if(!intact() || !await settled(g) || !intact())return false;
    const s=await snapshot(a),t=s.time;
    if(!intact() || !t || s.state!=='PLAYER_STATE_STOP' || !connected(s.rows,h.id) ||
        !Array.isArray(s.folders) || !Array.isArray(s.meta) || ident.conflictsPath(s.folders,[h]) ||
        texts(s.meta).some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) && !ident.provesFile([r],h)) ||
        !quiescent(h))return false;
    if(s.folders.length && !ident.exactPath(s.folders,h.file))return false;
    if(t.total===clock.total && t.elapsed>=t.total-40 && t.elapsed<=t.total)return true;
    // Some decoders clear their clock upon stopping. Require their previous
    // terminal tick and a still-held identity for this otherwise ambiguous STOP.
    return t.elapsed===0 && [0,1].includes(t.total) && clock.elapsed>=clock.total-40 &&
        clock.elapsed<=clock.total && Date.now()-clock.at<=3000 && ownFile(s,h);
}
async function release(opts,h){
    const g=h.grant,lease=require('./audio_lease');
    let clean=false;
    const run=async()=>{
        const end=Date.now()+6500;
        let stopAt=0,paused=null,acknowledged=false,proved=g.lastPlayingFile===h.file,stopProof=null;
        g.closedReceipt=null;
        while(valid(opts,g) && Date.now()<end){
            try{
                const s=await snapshot(h);
                if(!valid(opts,g) || !connected(s.rows,h.id))break;
                if(g.fileCheck){await settled(g);continue;}
                const candidate=[h.candidateAccepted===false?null:h.candidate,h].find(item=>item && own(s,item));
                if(candidate){
                    proved=true;g.last=Object.assign({},candidate,{total:candidate.total || (g.last && g.last.total),session:g.last && g.last.session || h.session});
                    if(!acknowledged)stopProof={id:h.id,file:candidate.file,opened:candidate.opened,marker:candidate.marker,
                        cc:h.cc,mp:h.mp,total:s.time && s.time.total,revision:opts.routeRevision||0};
                    if(acknowledged && s.state==='PLAYER_STATE_PAUSE' && s.time && Number.isFinite(s.time.elapsed)){
                        if(paused && paused.file===candidate.file && paused.elapsed===s.time.elapsed &&
                                paused.total===s.time.total){clean=true;break;}
                        paused={file:candidate.file,elapsed:s.time.elapsed,total:s.time.total};
                    }else paused=null;
                    if(!paused && Date.now()-stopAt>=750){
                        stopAt=Date.now();
                        const ack=await h.mp.callMethod('sendButtonEvent',{button:'STOP',action:'PRESS'},1000);
                        acknowledged=!!ack && ack.EntError==='OK';
                    }
                }else if(ident.conflictsPath(s.folders,[h,h.candidate].filter(Boolean))){g.revoked=true;break;}
                else if(s.state==='PLAYER_STATE_STOP' && (proved || stopAt)){clean=true;break;}
            }catch(e){}
            await wait(100);
        }
        if(clean && acknowledged && stopProof && valid(opts,g))g.closedReceipt=stopProof;
        if(clean && opts.closeBorrowedOwned && valid(opts,g) && proved){
            // A borrowed transport does not stay foreign after our exact file
            // has actually played. Full teardown must retire our stopped
            // player, as upstream does; retained handoffs never call release.
            const owner=stopProof || (g.lastPlayingFile===h.file ? h:null);
            if(owner && ident.inCache(owner.file,opts.cacheDir)){
                const s=await snapshot(h);
                const intact=()=>valid(opts,g) && opts.nativeGrant===g;
                const stopped=idle(s,h.id,owner,true);
                if(intact() && (own(s,owner) && s.state==='PLAYER_STATE_PAUSE' || stopped))
                    await require('./native_retire').close(opts,{id:h.id,cc:h.cc,grant:g,role:'owned-release'},intact,s.rows);
            }
        }
    };
    const pending=run().then(()=>{},()=>{});
    opts.borrowClosing=pending;
    pending.then(()=>{
        g.closed=clean;if(!clean)g.revoked=true;
        if(opts.borrowClosing===pending)opts.borrowClosing=null;
        for(const file of [h,h.candidate]){
            if(file)lease.unpin(opts,file.file);
        }
    });
    await Promise.race([pending,wait(500)]);
}
// A successful first playFile can precede the path, PLAY notification and
// mediaengine's actual open. Only wait for that exact initial acknowledged file.
async function firstOpenVisible(h,current,deadline,previous){
    const result=reason=>{if(h.onOpenResult)h.onOpenResult(reason);};
    while(current() && Date.now()<deadline){
        let s;
        try{s=await snapshot(h);}catch(e){result('read-error');throw e;}
        if(h.onOpenSnapshot)h.onOpenSnapshot(s,!!connected(s.rows,h.id));
        if(!current()){result('cancelled');return false;}
        if(!connected(s.rows,h.id)){result('route');return false;}
        if(!Array.isArray(s.folders) || !Array.isArray(s.meta)){result('unavailable-identity');return false;}
        if(own(s,h) && (!h.requirePlaying || s.state==='PLAYER_STATE_PLAY')){result('confirmed');return true;}
        if(!h.requirePlaying && stoppedOpen(s,h,previous)){result('new-stopped-file');return true;}
        const known=[h,previous].filter(Boolean);
        if(ident.conflictsPath(s.folders,known)){result('foreign-path');return false;}
        if(texts(s.meta).some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) &&
            !known.some(f=>ident.provesFile([r],f)))){result('foreign-metadata');return false;}
        // A folder hierarchy can be delivered before the file entry. It is
        // neither ownership proof nor a foreign media file: keep observing.
        result('waiting-identity');
        await wait(75);
    }
    result(current()?'timeout':'cancelled');
    return false;
}
// The normal borrowed-route button gate deliberately rejects STOP. This
// narrowly scoped continuation is for the newly proved file, not that gate.
async function resumeOpened(a,h,current,previous){
    const g=a.grant,revision=a.opts.routeRevision || 0;
    const intact=()=>current() && a.grant===g && a.opts.nativeGrant===g && g && !g.revoked &&
        a.connId===h.id && a.mp===h.mp && a.activeFile===h.file && a.opened===h.opened &&
        revision===(a.opts.routeRevision || 0);
    if(!intact() || !await settled(g) || !intact())throw denied();
    const s=await snapshot(h);
    if(h.onOpenSnapshot)h.onOpenSnapshot(s,!!connected(s.rows,h.id));
    if(!intact() || !await settled(g) || !intact() || !(own(s,h) || stoppedOpen(s,h,previous)))throw denied();
    if(s.state==='PLAYER_STATE_PLAY')return;
    const result=await h.mp.callMethod('sendButtonEvent',{button:'PLAY',action:'PRESS'},3000);
    if(!result || result.EntError!=='OK')throw new Error('BMW не подтвердила продолжение звука после перемотки');
    if(!intact())throw denied();
}
async function resumePending(opts,h,current,previous){
    const g=h.grant,revision=opts.routeRevision || 0;
    const intact=()=>current() && opts.nativeGrant===g && g && !g.revoked && g.seen &&
        revision===(opts.routeRevision || 0);
    if(!intact() || !await settled(g) || !intact())throw denied();
    const s=await snapshot(h);
    // Continuing the exact completed file stopped by this holder has an old
    // clock. Its prior physical/source receipt replaces the new-file/zero-clock
    // rule; an arbitrary stopped decoder or another hardlink never earns this.
    const continuation=h.reuseStoppedFile===true && previous && previous.samePlayback &&
        previous.stoppedByUs && previous.stopObserved && !previous.direction &&
        previous.grant===g && previous.id===h.id && previous.mp===h.mp && previous.cc===h.cc &&
        previous.file===h.file && previous.opened && h.opened &&
        previous.opened.dev===h.opened.dev && previous.opened.ino===h.opened.ino &&
        g.lastPlayingFile===h.file && s.state==='PLAYER_STATE_STOP' && s.time &&
        Number.isFinite(s.time.elapsed) && s.time.elapsed>=0 && Number.isFinite(s.time.total) &&
        s.time.total>=0 && s.time.elapsed<=s.time.total && ownFile(s,h);
    if(!intact() || !(own(s,h) || stoppedOpen(s,h,previous) || continuation))throw denied();
    if(s.state==='PLAYER_STATE_PLAY')return;
    const r=await h.mp.callMethod('sendButtonEvent',{button:'PLAY',action:'PRESS'},3000);
    if(!r || r.EntError!=='OK' || !intact())throw denied();
}
async function heldPlayback(opts,h,current){
    const intact=()=>(h.samePlayback || h.foregroundSwitch) && !h.grant.borrowed ?
        opts.routeNotifications && opts.nativeGrant===h.grant && h.grant.seen &&
        !h.grant.revoked && h.routeRevision===(opts.routeRevision||0) : valid(opts,h.grant);
    if(!current() || !intact() || !await settled(h.grant))return false;
    const s=await snapshot(h);
    if(!current() || !intact())return false;
    h.nativeStopped=retainedStopped(opts,h,s);
    if(h.nativeStopped){h.sample=null;return true;}
    if(h.stoppedByUs)return s.state==='PLAYER_STATE_PAUSE' && own(s,h) || idle(s,h.id,h);
    if(!own(s,h))return false;
    if(h.samePlayback)h.sample=s.state==='PLAYER_STATE_PLAY'?{time:s.time,at:s.clockAt}:null;
    return true;
}
// Sealed live windows share an MP40 connection. A connection ID and clocks
// alone do not identify whose file is decoding on that connection.
async function captureLiveEnd(a,current,t){
    const g=a.grant,h={id:a.connId,file:a.activeFile,opened:a.opened,marker:a.activeMarker,
        at:Date.now(),total:t.total,elapsed:t.elapsed,revision:a.opts.routeRevision||0};
    if(!g || !h.file || !current())return null;
    const s=await snapshot(a);
    if(!current() || g!==a.opts.nativeGrant || a.activeFile!==h.file || g.revoked || !g.seen ||
            !a.opts.routeNotifications || (a.opts.routeRevision||0)!==h.revision || !own(s,h) ||
            !s.time || s.time.total!==t.total || Math.abs(s.time.elapsed-t.elapsed)>400)return null;
    g.lastPlayingFile=h.file;g.liveEnd=h;return h;
}
async function liveWindow(a,current,end,terminalChoice,played){
    const g=a.grant;
    if(!g || !a.activeFile)return false;
    const rev=a.opts.routeRevision || 0;
    const intact=()=>current() && a.grant===g && a.opts.nativeGrant===g && !g.revoked &&
        a.opts.routeNotifications && g.seen && rev===(a.opts.routeRevision||0) &&
        (!g.borrowed || valid(a.opts,g));
    if(!intact() || !await settled(g))return false;
    const h={id:a.connId,file:a.activeFile,opened:a.opened,marker:a.activeMarker};
    const s=await snapshot(a);
    if(!intact() || !await settled(g) || !intact())return false;
    if(own(s,h)){g.lastPlayingFile=h.file;return true;}
    if(g.lastPlayingFile!==h.file || s.state!=='PLAYER_STATE_STOP' || !connected(s.rows,h.id) ||
        !Array.isArray(s.folders) || !Array.isArray(s.meta) || ident.conflictsPath(s.folders,[h]) ||
        texts(s.meta).some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) && !ident.provesFile([r],h)))return false;
    const t=s.time;
    // MP40 can stop at8191 while reporting8192 total. Match the existing
    // 40ms end boundary in LivePlayer.time, only for this proved stopped file.
    const atEnd=!!(t && t.total>1 && Number.isFinite(t.elapsed) && t.elapsed>=t.total-40 && t.elapsed<=t.total);
    if(!end){
        // A last PLAY sample is not guaranteed. Rebuild the terminal proof
        // from the confirmed window, current route, exact EOF and actual FD.
        return !!(played && played.grant===g && played.file===h.file && played.id===h.id &&
            played.routeRevision===rev && t && played.total>1 && t.total===played.total && atEnd &&
            ident.exactPath(s.folders,h.file) && ident.engineHasFile(h.file,h.opened) && quiescent(h) && intact());
    }
    if(end!==g.liveEnd || end.lost || rev!==end.revision || end.file!==h.file)return false;
    if(!t || (s.folders.length && !ident.exactPath(s.folders,h.file)) ||
            !quiescent(h) || !intact())return false;
    // A slow HLS refresh can outlast a recently released file receipt. If
    // the old window is still open, validate its live descriptor instead.
    // A coarse native clock can jump from >350ms before EOF straight to STOP.
    // Fresh exact EOF plus the same physical descriptor is terminal proof;
    // it does not depend on a prior near-end tick having been delivered.
    if(!terminalChoice && Date.now()-end.at>3000){
        if(t.total!==end.total || !atEnd ||
                !ident.exactPath(s.folders,h.file) || !ident.engineHasFile(h.file,h.opened))return false;
    }
    if(t.total===end.total && t.elapsed>=t.total-350 && t.elapsed<=t.total)return true;
    return end.terminalSeen===true && t.elapsed===0 && [0,1].includes(t.total);
}
// MP40 can retain a finished private pin after its producer and original
// link are gone. A foreground replacement may use this file as evidence.
function protectedPin(opts,file){
    const dir=path.join(opts.cacheDir,'.native-vk');
    if(!ident.inCache(file,opts.cacheDir) || path.dirname(file)!==dir)return null;
    let fd;
    try{
        const parent=fs.lstatSync(dir),opened=ident.fileStamp(file);
        if(!opened || fs.realpathSync(dir)!==dir || !parent.isDirectory() ||
                parent.uid!==process.getuid() || (parent.mode&0o022))return null;
        fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW);
        const st=fs.fstatSync(fd);
        if(!st.isFile() || st.nlink<1 || st.dev!==opened.dev || st.ino!==opened.ino)return null;
        const marker=ident.controlMarker(fd,st.size);
        return marker?{file,opened,marker}:null;
    }catch(e){return null;}
    finally{if(fd!==undefined)fs.closeSync(fd);}
}
// MP40 can retain a finished private file in either STOP or PAUSE.
function completedPin(opts,s,id){
    const t=s.time;
    if(!['PLAYER_STATE_STOP','PLAYER_STATE_PAUSE'].includes(s.state) || !connected(s.rows,id) || !t ||
            !Number.isSafeInteger(t.total) || t.total<=1 || t.elapsed!==t.total ||
            !Array.isArray(s.folders) || s.folders.length!==1 || !Array.isArray(s.meta))return null;
    const raw=s.folders[0] && s.folders[0].name;
    if(typeof raw!=='string')return null;
    const pin=protectedPin(opts,raw.replace(/^file:\/\//,''));
    if(!pin || texts(s.meta).some(r=>[16,'FILE_NAME',42,'DESCRIPTION'].includes(r.key) && !ident.provesFile([r],pin)) ||
            !ident.engineHasFile(pin.file,pin.opened) || !quiescent(pin))return null;
    return Object.assign(pin,{id,completed:true,total:t.total});
}
function terminalPin(opts,s,id){
    if(s.state!=='PLAYER_STATE_STOP')return null;
    const pin=completedPin(opts,s,id);
    if(!pin)return null;
    const g=opts.nativeGrant;
    const liveGrant=g && !g.revoked && g.seen && g.id===id && g.lastPlayingFile===pin.file;
    if(!liveGrant && !recorded(opts,id,false))return null;
    return pin;
}
async function busyEvidence(a,id,focus){
    try{
        const s=await snapshot(a);
        const rows=Array.isArray(s.folders)?s.folders:[];
        const name=rows.length && rows[rows.length-1] && rows[rows.length-1].name;
        const file=typeof name==='string'?name.replace(/^file:\/\//,''):null;
        const inCache=file && ident.inCache(file,a.opts.cacheDir);
        const pin=inCache?protectedPin(a.opts,file):null,st=inCache?ident.fileStamp(file):null;
        return {at:new Date().toISOString(),state:['PLAYER_STATE_STOP','PLAYER_STATE_PLAY','PLAYER_STATE_PAUSE'].includes(s.state)?s.state:null,
            elapsed:s.time && Number.isFinite(s.time.elapsed)?s.time.elapsed:null,total:s.time && Number.isFinite(s.time.total)?s.time.total:null,
            path:!file?'empty':pin?'own-pin':inCache?'cache':'external',dev:st && st.dev,ino:st && st.ino,
            exactFD:!!(st && ident.engineHasFile(file,st)),marker:!!pin,sameBootRoute:Number.isInteger(id) && recorded(a.opts,id,false),
            selection:focus && ['selected','unavailable'].includes(focus.selection)?focus.selection:null};
    }catch(e){return {at:new Date().toISOString(),unavailable:true};}
}
// A selector can stay on MP40 when a different app takes its decoder.
async function foreignFile(a,reported,current){
    const file=a.activeFile,opened=a.opened;
    if(!file || !ident.conflictsPath(reported,[{file}]) || ident.engineHasFile(file,opened))return false;
    const s=await snapshot(a);
    if(!current() || !ident.conflictsPath(s.folders,[{file}]))return false;
    const next=previousTrack(s,a.connId,false,a.opts.cacheDir);
    return !!(next && next.opened && !ident.inCache(next.file,a.opts.cacheDir) &&
        ident.exactPath(reported,next.file) && ident.engineHasFile(next.file,next.opened) && !ident.engineHasFile(file,opened));
}
async function beforeChoice(opts,h,session,current){
    const g=h.grant,revision=opts.routeRevision || 0;
    await settled(g);
    if(!current())return false;
    const s=await snapshot(h);
    if(!current())return false;
    const active=g.borrowed?valid(opts,g):opts.routeNotifications && opts.nativeGrant===g && !g.revoked && g.seen;
    if(active && !g.fileCheck && (opts.routeRevision||0)===revision && own(s,h)){
        // The foreground choice can verify the first open before its asynchronous
        // clock callback. Hand the same confirmed file to holdForeground().
        g.lastPlayingFile=h.file;
        return true;
    }
    if(ident.conflictsPath(s.folders,[h])){
        // A previous playback capability cannot cover somebody else's item.
        // Retire only our local handle. The new UI choice is a different intent.
        h.grant.revoked=true;
        const previous=previousTrack(s,h.id,false,opts.cacheDir);
        if(previous)session.previousTrack=previous;
    }
    return false;
}
module.exports={completedPin,vodEnded,recoverPrivate,resetSeekRoute,unusedSeekReservation,busyEvidence,foreignFile,captureLiveEnd,liveWindow,committed,settled,firstOpenVisible,resumeOpened,resumePending,sameFileSnapshot:ownFile,beforeChoice,heldPlayback,retainedStopped,snapshot,open,recorded,release,authorize,confirm,observe,stopped};
