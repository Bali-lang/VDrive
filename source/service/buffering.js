'use strict';
// Keep the BMW audio clock and growing video together on a slow connection.
const path = require('path');
const fs = require('fs');
const confirmSeek = require('./audio_position').confirmSeek;

function install(d) {
    d.streamWait = null;
    d.audioPauseRevision = 0;
    d.audioPauseStopped = Promise.resolve();
    const isBuffering = d.isBuffering.bind(d);
    d.isBuffering = () => !!d.streamWait || !!d.switching || isBuffering();
    const check = d.checkBuffering.bind(d);
    const time = d.onTime.bind(d);
    d.onTime = value => {
        if (d.streamWait && !d.tickWaiter) return;
        return time(value);
    };
    // A local rebuffer owns the current file, not a new BMW connection.
    const legacyHold=d.hold.bind(d);
    let pendingHold=null,opening=null,reopening=null,pendingSeekHold=null;
    function tracked(){
        return d.opts.retireNativeAudio && d.backgroundButtons && d.audio.grant;
    }
    function retained(){
        const h=d.backgroundButtons && d.backgroundButtons.transfer;
        if(!h || !h.samePlayback || h.cancelled || !h.grant || h.grant!==d.opts.nativeGrant || h.grant.revoked)return null;
        if(h.gen===d.gen)return h;
        const c=d.cur;
        return c && c.gen===d.gen && !c.stopped && c.seekLease===h && h.stopObserved &&
            h.seekItem===c.id && h.client===d.client ? h : null;
    }
    async function takeCurrent(c){
        const h=retained() || await d.backgroundButtons.holdCurrent(c,d.audio.activeFile);
        if(!h)throw Error('BMW не подтвердила текущий файл VDrive');
        return h;
    }
    d.hold=function(ms){
        if(!tracked())return legacyHold(ms);
        const c=d.cur,gen=d.gen;
        d.elapsed=ms;d.stoppedAt=ms;d.sawPlay=false;
        if(pendingHold && pendingHold.gen===gen)return pendingHold.done;
        const entry={gen};pendingHold=entry;
        const current=()=>d.cur===c && d.gen===gen && c && !c.stopped;
        entry.done=(async()=>{
            if(d.audio.positioning)await d.audio.finishSeek();
            if(opening)await opening;
            if(!current())return;
            const h=await takeCurrent(c);
            if(!current() || h.stopObserved)return;
            if(pendingSeekHold && pendingSeekHold.clip===c)h.seekItem=c.id;
            if(!await d.backgroundButtons.stopHeld(h,current) && current())
                throw Error('BMW не подтвердила остановку собственного файла');
        })().then(()=>{if(pendingHold===entry)pendingHold=null;},error=>{
            if(pendingHold===entry)pendingHold=null;
            if(current())return d.failPlayback(error.message);
        });
        return entry.done;
    };
    function hold(ms) {
        if (d.streamWait) {
            d.streamWait.ms = ms; d.elapsed = ms; d.stoppedAt = ms;
            return d.streamWait;
        }
        const wait = {gen:d.gen, ms:ms, recovering:false};
        d.streamWait = wait;
        d.toYtdec('pause');
        wait.stopped = Promise.resolve(d.hold(ms)).catch(error => {
            if (wait.gen === d.gen) return d.failPlayback(error.message);
        });
        return wait;
    }
    d.checkBuffering = function () {
        if(d.nativePlaylist && d.nativePlaylist.pendingFor(d.cur,d.gen))return;
        if (!d.streamWait && d.videoOn && d.fetcher && d.ticking && d.state === 'playing' &&
                !d.paused && !d.switching && !d.headWait && d.elapsed + 1000 > d.fetchedMs) hold(d.elapsed);
        check();
        const wait = d.streamWait;
        if (!wait || wait.recovering || wait.gen !== d.gen || d.paused || d.switching || d.headWait || d.state !== 'playing') return;
        if (d.videoOn && d.fetchedMs !== Infinity && d.fetchedMs < wait.ms + d.opts.startVideoMs) return;
        if (d.head && !d.fullReady && wait.ms > d.head.ms - d.opts.headMarginMs) {
            if (!d.cur || !(d.cur.latestHeadMs >= wait.ms + d.opts.headMarginMs)) return;
            d.head = {ms:d.cur.latestHeadMs};
        }
        wait.recovering = true;
        const target = wait.ms;
        wait.stopped.then(async () => {
            if (wait.gen !== d.gen || d.paused) return;
            d.stoppedAt = wait.ms;
            await d.replayAt('buffer');
        }).catch(error => {
            if (wait.gen === d.gen) return d.failPlayback(error.message);
        }).then(() => {
            if (d.streamWait !== wait) return;
            if (wait.gen === d.gen && (wait.ms !== target || d.paused) &&
                    (d.state === 'playing' || d.state === 'paused')) {
                wait.stopped = Promise.resolve(d.hold(wait.ms));
                if (d.fullReady) { d.head = null; d.headWait = false; }
                wait.recovering = false; d.checkBuffering();
            } else {
                d.streamWait = null; check();
                if (wait.gen === d.gen && d.head && d.fullReady) d.onFullAudio();
            }
        });
    };
    const seek = d.seek.bind(d);
    d.seek = async function (ms) {
        ms = Math.max(0, Math.floor(Number(ms) || 0));
        if (d.total) ms = Math.min(ms, Math.max(0, d.total - 1000));
        const c = d.cur;
        if(c && c.indexed)c.positionIntent={ms};
        if(pendingSeekHold && pendingSeekHold.clip===c && pendingSeekHold.gen===d.gen){
            pendingSeekHold.ms=ms;
            return pendingSeekHold.done;
        }
        const preparing=d.restart;
        const freshSeek=preparing && preparing.seekRestart && c && c.seekRestart===preparing;
        if(freshSeek){
            preparing.ms=ms;preparing.sought=true;
            if(preparing.opening || c.gen!==d.gen)return;
            if(c.indexed===undefined && Math.abs(ms-c.windowTarget)<=20000)return;
        }
        if(preparing && preparing.seekLease && c && preparing.seekLease.seekItem===c.id &&
                (c.seekLease===preparing.seekLease || d.backgroundButtons.transfer===preparing.seekLease)){
            preparing.ms=ms;preparing.sought=true;
            // A dispatched open/seek is already ordered for this window.
            // Apply the newest position to the confirmed file, then retarget
            // only if the new window does not cover it.
            if(preparing.opening || c.gen!==d.gen || c.seekLease!==preparing.seekLease)return;
            if(c.indexed===undefined && Math.abs(ms-c.windowTarget)<=20000)return;
        }
        const pendingIndex=c && c.indexed===undefined && preparing &&
            (freshSeek || preparing.seekLease && c.seekLease===preparing.seekLease);
        if (c && c.gen === d.gen && !c.stopped && (c.indexed || pendingIndex) && ['preparing','playing','paused'].includes(d.state)) {
            const start = Math.max(c.audioOrigin || 0, c.videoOrigin || 0);
            const audioEnd = d.fullReady ? Infinity : c.latestHeadMs || 0;
            const available = Math.min(d.videoOn ? d.fetchedMs : Infinity, audioEnd);
            const previousTarget = d.waiting() ? c.windowTarget : d.elapsed;
            const distant = ms > available + 20000 && Math.abs(ms - previousTarget) > 20000;
            if (pendingIndex || ms + 150 < start || distant) {
                const restore = {ms:ms, paused:d.paused || (d.restart && d.restart.paused), height:c.height, durationMs:c.durationMs || d.total, restore:true};
                if(tracked() || freshSeek){
                    const move={clip:c,gen:d.gen,ms,choice:d.itemChoice};pendingSeekHold=move;
                    move.done=(async()=>{
                        const b=d.backgroundButtons,client=d.client,revision=b.revision,epoch=b.viewEpoch||0;
                        const foreground=!!client && !b.viewHidden;
                        const choice=()=>d.client===client && b.revision===revision &&
                            (!foreground || !b.viewHidden && (b.viewEpoch||0)===epoch);
                        const current=()=>pendingSeekHold===move && d.cur===c && !c.stopped &&
                            d.gen===move.gen && d.itemChoice===move.choice && choice();
                        let previous=freshSeek && preparing.seekRestart.previous;
                        if(opening)await opening;
                        if(!current())return;
                        const retainedFile=retained();
                        if(tracked() && (d.audio.activeFile || retainedFile)){
                            const a=d.audio,h=Object.assign({},retainedFile || b.handle(a)),grant=h.grant;
                            Object.assign(h,{samePlayback:true,routeRevision:d.opts.routeRevision||0});
                            if(foreground)Object.assign(h,{foreground:true,source:undefined,viewEpoch:epoch,sourceRevision:revision});
                            const intact=()=>current() && (retainedFile?b.transfer===retainedFile:
                                a.grant===grant && a.activeFile===h.file) &&
                                d.opts.nativeGrant===grant && !grant.revoked;
                            if(!await b.proof(h,intact,true) || !intact()){
                                if(current())return d.failPlayback('BMW изменила источник перед перемоткой');
                                return;
                            }
                            previous={file:h.file,opened:h.opened,marker:h.marker};
                        }else if(!freshSeek || !preparing.seekRestart.current())return;
                        if(!current())return;
                        restore.ms=move.ms;
                        restore.paused=d.paused || (d.restart && d.restart.paused);
                        restore.seekRestart={current:choice,previous};
                        pendingSeekHold=null;
                        // Use normal release/open for this seek only. Other
                        // track changes keep their retained-connection path.
                        return d.play(c.id,c.rect,c.fill,restore.ms,d.lastQuality,c.skip,restore);
                    })();
                    try{return await move.done;}finally{if(pendingSeekHold===move)pendingSeekHold=null;}
                }
                return d.play(c.id,c.rect,c.fill,ms,d.lastQuality,c.skip,restore);
            }
        }
        if (d.restart) { d.restart.ms = ms; d.restart.sought = true; }
        if (c && d.head && !d.fullReady && !d.switching && !d.streamWait &&
                ms >= d.head.ms - d.opts.headMarginMs && c.latestHeadMs > d.head.ms &&
                ms + d.opts.headMarginMs <= c.latestHeadMs && (!d.videoOn || ms + 1000 <= d.fetchedMs)) {
            const gen = d.gen;
            if (d.headWait) await d.headStop;
            if (gen !== d.gen || d.cur !== c) return;
            d.head = {ms:c.latestHeadMs}; d.headWait = false; d.elapsed = d.stoppedAt = ms;
            if (!d.paused && !d.waiting()) return d.replayAt('audio prefix');
            return;
        }
        if (d.headWait && d.head && ms <= d.head.ms - d.opts.headMarginMs && (d.streamWait ||
                (d.videoOn && d.fetcher && ms + 1000 > d.fetchedMs))) {
            d.headWait = false;
        }
        if (d.streamWait || (!d.switching && d.videoOn && d.fetcher && !d.waiting() &&
                (d.state === 'playing' || d.state === 'paused') && ms + 1000 > d.fetchedMs)) {
            hold(ms); d.toYtdec('seek ' + ms); d.checkBuffering(); return;
        }
        if (d.switching) { d.elapsed = ms; d.stoppedAt = ms; return; }
        return seek(ms);
    };
    const pause = d.pause.bind(d);
    d.pause = function () {
        const reopening = d.switching && d.state === 'playing' && !d.waiting();
        if (reopening) d.audioPauseRevision++;
        const stopped = pause();
        if (reopening) d.audioPauseStopped = Promise.resolve(stopped);
        return stopped;
    };
    const resume = d.resume.bind(d);
    d.resume = function () {
        if (d.switching && d.state === 'paused') {
            d.paused = false; d.setState('playing'); return Promise.resolve();
        }
        if (d.streamWait && d.state === 'paused') {
            d.paused = false; d.setState('playing'); d.checkBuffering(); return Promise.resolve();
        }
        return resume();
    };
    const stop = d.stop.bind(d);
    d.stop = function (reason,transfer) { d.streamWait = null; d.switching = false; return stop(reason,transfer); };
    const video = d.setVideo.bind(d);
    d.setVideo = function (on) { const result = video(on); d.checkBuffering(); return result; };
    const fullAudio = d.onFullAudio.bind(d);
    d.onFullAudio = function () {
        if (d.streamWait) {
            d.fullReady = true;
            if (!d.streamWait.recovering) { d.head = null; d.headWait = false; }
            d.checkBuffering(); return;
        }
        return fullAudio();
    };
    async function reopenAt(why, full, operation) {
        if (d.switching || !d.cur) return;
        const gen = d.gen;
        const wait = d.streamWait, waitTarget = wait && wait.ms;
        const movedWait = () => wait && (d.streamWait !== wait || wait.ms !== waitTarget);
        d.switching = true; d.sawPlay = false;
        if (full || d.fullReady) { d.head = null; d.headWait = false; }
        const file = path.join(d.cur.dir, d.head ? 'audio.head.m4a' : 'audio.m4a');
        d.log('audio reopen: ' + why + ' at ' + d.elapsed);
        d.toYtdec('pause');
        d.checkBuffering();
        let timer, wake;
        try {
            for (;;) {
                const pauseRevision = d.audioPauseRevision;
                await d.audioPauseStopped;
                if (gen !== d.gen || d.paused || movedWait()) return;
                if (pauseRevision !== d.audioPauseRevision) continue;
                if(pendingHold && pendingHold.gen===gen)await pendingHold.done;
                if(gen!==d.gen || d.paused || movedWait())return;
                const h=tracked()?await takeCurrent(d.cur):null;
                if(gen!==d.gen || d.paused || movedWait())return;
                const tick = new Promise(resolve => {
                    wake = () => resolve(true);
                    d.tickWaiter = wake;
                    timer = setTimeout(() => resolve(false), 3000);
                });
                if(h){
                    operation.handle=h;
                    const task=d.backgroundButtons.open(h,d.audio,file,()=>d.gen===gen);
                    opening=task;
                    try{await task;}finally{if(opening===task)opening=null;}
                }else{
                    // Standalone core users without the production native lease.
                    if (!d.audio.backgroundManager) {
                        await d.hold(d.stoppedAt == null ? d.elapsed : d.stoppedAt);
                        if(gen!==d.gen || pauseRevision!==d.audioPauseRevision)continue;
                        await d.audio.release();
                    }
                    if(gen!==d.gen || d.paused || movedWait())return;
                    await d.startAudio(file,gen);
                }
                if (gen !== d.gen) return;
                // open() itself observes two increasing MP40 clocks for the new file.
                const started = h || await tick;
                if(h)d.backgroundClock=null;
                clearTimeout(timer);
                if (d.tickWaiter === wake) d.tickWaiter = null;
                if (gen !== d.gen) return;
                if (pauseRevision !== d.audioPauseRevision) continue;
                if (d.paused || movedWait()) return;
                if (!started) throw new Error('Аудиоплеер не начал воспроизведение');
                const targetNow=()=>d.stoppedAt!=null?d.stoppedAt:
                    h && Number.isFinite(h.replaceMs)?h.replaceMs:d.elapsed;
                let target, position;
                do {
                    target = targetNow();
                    const origin = d.cur.audioOrigin || 0;
                    position = await confirmSeek(d.audio, Math.max(0, target - origin),
                        () => gen === d.gen && !d.paused && d.state === 'playing' &&
                            pauseRevision === d.audioPauseRevision && !movedWait() &&
                            targetNow() === target,
                        d.opts, line => d.log(line));
                    if (position && origin) position = {elapsed:position.elapsed + origin, total:position.total + origin};
                    if (gen !== d.gen) return;
                    if (pauseRevision !== d.audioPauseRevision) break;
                    if (d.paused || movedWait()) return;
                    if (d.state !== 'playing') return;
                } while (targetNow() !== target);
                if (pauseRevision !== d.audioPauseRevision) continue;
                if (!position) return;
                d.elapsed = position.elapsed; d.stoppedAt = null;
                d.lastTickAt = Date.now(); d.lastProgress = d.lastTickAt;
                d.settle = {ms:position.elapsed, until:Date.now()+3000};
                d.toYtdec('seek ' + position.elapsed); d.toYtdec('resume');
                if (!d.head) try { fs.unlinkSync(path.join(d.cur.dir, 'audio.head.m4a')); } catch (error) { /* no head left */ }
                d.enablePlaybackButtons(gen);
                break;
            }
        } catch (error) {
            if (gen === d.gen) { d.switching = false; await d.failPlayback(why + ': ' + error.message); }
        } finally {
            clearTimeout(timer);
            if (d.tickWaiter === wake) d.tickWaiter = null;
            if (gen === d.gen) { d.switching = false; d.checkBuffering(); }
        }
        if (gen === d.gen && !d.streamWait && d.head && d.fullReady) return d.onFullAudio();
    }
    function replace(why,full){
        if(d.switching || !d.cur)return Promise.resolve();
        const operation={gen:d.gen,grant:tracked(),handle:null};
        reopening=operation;
        operation.done=reopenAt(why,full,operation);
        const clear=()=>{if(reopening===operation)reopening=null;};
        operation.done.then(clear,clear);
        return operation.done;
    }
    // Until the native replacement finishes, the old file and its route are
    // temporarily held by the transfer instead of the Audio handle.
    d.pendingAudioReplacement=function(){
        return reopening && reopening.grant && reopening.gen===d.gen ? reopening:null;
    };
    d.switchToFull = function () { return replace('audio switch', true); };
    d.replayAt = function (why) { return replace(why || 'audio replay', false); };
}

module.exports = { install };
