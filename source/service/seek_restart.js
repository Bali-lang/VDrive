'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// A seek inside one video is a normal audio restart, not a queue handoff.
const ident=require('./audio_identity');
const idle=require('./idle_route');
const confirmSeek=require('./audio_position').confirmSeek;
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const diagnostics=require('./seek_diagnostics');
const cancelled=()=>Object.assign(new Error('Перемотка отменена: BMW выбрала другой источник'),{unownedRoute:true});

async function open(d,file,gen,restore){
    const a=d.audio,c=d.cur,intent=restore.seekRestart,epoch=d.audioEpoch;
    const current=()=>d.audioEpoch===epoch && d.gen===gen && d.cur===c && !c.stopped && d.restart===restore &&
        c.seekRestart===restore && intent.current();
    if(!current())throw cancelled();
    const started=Date.now();
    const progress=restore.seekProgress={kind:'fresh-seek',phase:'open',waitMs:15000,elapsedMs:0};
    const startup={current,previous:intent.previous,onRoute:(rows,id,ready,reason)=>{
        progress.phase=ready?'open':'route';
        diagnostics.route(progress,rows,id,ready,reason==='route-timeout');diagnostics.step(progress,reason);
    },onRouteReadError:()=>diagnostics.readFailure(progress,'listOfMainConnections'),
        onBorrowedSnapshot:(s,h,previous,route)=>{
            progress.phase='file';
            diagnostics.observe(progress,s,h,previous,route);
            progress.continuity={requestCurrent:current(),generationMatches:d.gen===gen,clipMatches:d.cur===c,
                restartMatches:d.restart===restore,activeGrantMatches:d.opts.nativeGrant===h.grant,
                grantRevoked:!!h.grant.revoked,pendingFileMatches:h.grant.pending===h};
        },onBorrowedResult:reason=>diagnostics.step(progress,reason),
        onBorrowedReadError:k=>diagnostics.readFailure(progress,k)};
    a.seekStartup=startup;
    try{
        try{await a.play(file,current);}
        catch(error){
            if(!current() || error.unownedRoute || error.seekRouteNotReady || error.seekOpenFailed)throw error;
            await a.release();
            await sleep(d.opts.audioRetryMs);
            if(!current())throw cancelled();
            await a.play(file,current);
        }
        if(!current())throw cancelled();
        const grant=a.grant,activeFile=a.activeFile;
        const h={id:a.connId,file:activeFile,opened:a.opened,marker:a.activeMarker,mp:a.mp,cc:a.cc,
            cacheDir:d.opts.cacheDir,allowStoppedOpen:true,openAck:a.firstOpenAck};
        const present=()=>{
            const request=current();
            progress.continuity={requestCurrent:request,generationMatches:d.gen===gen,
                clipMatches:d.cur===c,restartMatches:d.restart===restore,grantMatches:a.grant===grant,
                activeGrantMatches:d.opts.nativeGrant===grant,grantRevoked:!!(grant && grant.revoked),
                routeMatches:a.connId===h.id,fileMatches:a.activeFile===activeFile};
            return request && !!grant && a.grant===grant && d.opts.nativeGrant===grant &&
                !grant.revoked && a.connId===h.id && a.activeFile===activeFile;
        };
        h.onOpenSnapshot=(s,route)=>{
            try{diagnostics.observe(progress,s,h,intent.previous,route);}catch(e){progress.observationUnavailable=true;}
        };
        h.onOpenResult=reason=>{diagnostics.step(progress,reason);};
        h.onSnapshotReadError=k=>{diagnostics.readFailure(progress,k);};
        progress.phase='file';
        if(!await idle.firstOpenVisible(h,present,Date.now()+15000,intent.previous) || !present())
            throw new Error('BMW не подтвердила открытие звука после перемотки');
        // Both the path and the decoder FD have now identified the new file.
        grant.lastPlayingFile=activeFile;
        const active=()=>present() && ident.engineHasFile(activeFile,h.opened);
        const pauseOpening=async()=>{
            if(!restore.paused)return false;
            // A paused decoder may acknowledge setTime without moving. Keep
            // the user's latest target and position a fresh open on resume.
            await a.release();
            if(!current())throw cancelled();
            restore.positionDeferred=true;
            restore.deferredPrevious={file:activeFile,opened:h.opened,marker:h.marker};
            d.elapsed=d.stoppedAt=restore.ms;
            d.total=c.durationMs || 0;
            progress.phase='paused';progress.target=restore.ms;
            return true;
        };
        if(await pauseOpening())return;
        // A new file can retain PAUSE or STOP after the preceding decoder was
        // stopped. Resume its verified inode before asking for a playing clock.
        if(['PLAYER_STATE_PAUSE','PLAYER_STATE_STOP'].includes(progress.state) && !restore.paused){
            progress.phase='resume';
            await idle.resumeOpened(a,h,active,intent.previous);
            h.requirePlaying=true;
            if(!await idle.firstOpenVisible(h,active,Date.now()+5000,intent.previous) || !active())
                throw new Error('BMW не подтвердила продолжение звука после перемотки');
        }
        const positioned={currentTime:()=>a.currentTime(),seek:async(ms,onDispatch)=>{
            if(!active() || !await ident.held(h,active) || !active())return;
            return a.seek(ms,()=>{
                if(!active())throw cancelled();
                if(onDispatch)onDispatch();
            });
        }};
        positioned.seek.reportsDispatch=true;
        while(active()){
            if(await pauseOpening())return;
            const target=restore.ms,origin=c.audioOrigin||0;
            const start=Math.max(origin,c.videoOrigin||0),end=d.head?d.head.ms:Infinity;
            // The first video frame may start slightly after zero. Fetching
            // the beginning again cannot produce an earlier frame.
            const atBeginning=target===0 && origin===0 && c.windowTarget===0;
            if((!atBeginning && target+150<start) || target>end-d.opts.headMarginMs ||
                    d.videoOn && Number.isFinite(d.fetchedMs) && target+d.opts.startVideoMs>d.fetchedMs){
                const next=Object.assign({},restore,{ms:target,opening:false,seekProgress:undefined,
                    seekRestart:{current:intent.current,previous:{file:activeFile,opened:h.opened,marker:h.marker}}});
                return d.play(c.id,c.rect,c.fill,target,d.lastQuality,c.skip,next);
            }
            progress.phase='position';progress.target=target;
            const value=await confirmSeek(positioned,Math.max(0,target-origin),
                ()=>active() && !restore.paused && restore.ms===target,d.opts,line=>d.log(line));
            if(!active())throw cancelled();
            if(!value)continue; // the finger selected another position during the RPC
            progress.phase='confirmed';progress.time=value;
            restore.positionConfirmed={target};
            d.elapsed=value.elapsed+origin;
            d.total=c.durationMs || value.total+origin;
            d.lastTickAt=d.lastProgress=Date.now();
            d.backgroundClock={gen,time:value.elapsed,total:value.total,at:d.lastTickAt};
            d.settle={ms:d.elapsed,until:d.lastTickAt+3000};
            return;
        }
        throw cancelled();
    }finally{
        progress.elapsedMs=Date.now()-started;
        if(a.seekStartup===startup)a.seekStartup=null;
    }
}

module.exports={open};
