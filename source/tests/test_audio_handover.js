'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const create=require('../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vk-audio-handover-'));
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
function remove(dir){
    fs.readdirSync(dir).forEach(name=>{
        const file=path.join(dir,name);
        if(fs.lstatSync(file).isDirectory())remove(file);else fs.unlinkSync(file);
    });
    fs.rmdirSync(dir);
}
async function until(fn){for(let i=0;i<300;i++){if(fn())return;await sleep(2);}throw new Error('handover test timed out');}
function player(name){
    const d=create({root:path.join(root,name),wireguardInstalled:false,backend:async()=>[],
        player:{noSetuid:true,log:()=>{},audioSeekWaitMs:30,audioSeekPollMs:5,audioSeekAttempts:3}});
    d.emit=()=>{};d.state='playing';d.ticking=true;d.videoOn=true;d.gen=1;d.total=90000;d.elapsed=10000;
    d.cur={id:'AUDIO000001',dir:root,durationMs:90000};d.head={ms:30000};d.fullReady=false;
    d.videoCommands=[];d.seeks=[];d.actual=0;
    d.toYtdec=cmd=>d.videoCommands.push(cmd);
    d.audio.release=async()=>{};d.audio.button=async()=>{};
    d.audio.play=async()=>{d.actual=0;setImmediate(()=>d.onTime({elapsed:0,total:90000}));};
    d.audio.currentTime=async()=>({elapsed:d.actual,total:90000});
    d.audio.seek=async ms=>{
        d.seeks.push(ms);
        // BMW may acknowledge setTime but ignore the first command while opening.
        if(d.seeks.length>=2)d.actual=ms;
        return {EntError:'OK'};
    };
    return d;
}
(async()=>{
    const d=player('ignored-first');
    const readClock=d.audio.currentTime;
    d.audio.currentTime=async()=>{
        if(d.actual!==10000)assert(!d.videoCommands.includes('resume'),'video must wait for the applied seek');
        const child=d.child;let killed=false;
        d.child={kill:()=>{killed=true;}};d.lastProgress=Date.now()-10000;d.fetchedMs=Infinity;
        d.watchdog();d.child=child;
        assert(!killed,'intentional audio synchronization cannot count as a dead video decoder');
        // An old event is not evidence that the newly opened file sought.
        d.onTime({elapsed:10000,total:30000});
        return readClock();
    };
    await d.onFullAudio();
    assert(d.seeks.length>=2,'a successful RPC reply must not count as a completed seek');
    assert.strictEqual(d.actual,10000,'audio position must match before video resumes');
    assert(d.videoCommands.includes('resume'));assert(!d.switching);
    const mismatch=player('never-seeks');
    mismatch.audio.seek=async ms=>{mismatch.seeks.push(ms);return {EntError:'OK'};};
    await mismatch.onFullAudio();
    assert.strictEqual(mismatch.state,'error','an unconfirmed seek must not pretend playback resumed');
    assert(!mismatch.videoCommands.includes('resume'));
    const changed=player('changed-target');let go;
    changed.audio.currentTime=()=>new Promise(resolve=>{go=()=>resolve({elapsed:changed.actual,total:90000});});
    const switching=changed.onFullAudio();await until(()=>!!go);
    await changed.seek(24000);
    changed.audio.currentTime=async()=>({elapsed:changed.actual,total:90000});go();await switching;
    assert.strictEqual(changed.actual,24000);assert.strictEqual(changed.seeks.slice(-1)[0],24000);
    assert(changed.videoCommands.includes('seek 24000'));assert(!changed.switching);
    // Buffer recovery and resume must use the same confirmation path.
    const replay=player('replay');replay.head=null;replay.fullReady=true;
    replay.elapsed=replay.stoppedAt=61000;
    await replay.replayAt('buffer');
    assert.strictEqual(replay.actual,61000);assert.strictEqual(replay.seeks.length,2);
    assert(replay.videoCommands.includes('resume'));
    // A getter reply can legitimately arrive after the audio has advanced.
    const advancing=player('getter-latency');
    advancing.audio.seek=async ms=>{advancing.seeks.push(ms);advancing.actual=ms+600;};
    await advancing.onFullAudio();
    assert.strictEqual(advancing.seeks.length,1);
    assert.strictEqual(advancing.elapsed,10600);assert(advancing.videoCommands.includes('seek 10600'));
    // Pause while querying the hardware cannot be undone by a delayed reply.
    const paused=player('pause-query');let finishPaused;
    paused.audio.currentTime=()=>new Promise(resolve=>{finishPaused=()=>resolve({elapsed:10000,total:90000});});
    const pausing=paused.onFullAudio();await until(()=>!!finishPaused);
    await paused.pause();const pausedAt=paused.videoCommands.length;
    finishPaused();await pausing;
    assert.strictEqual(paused.state,'paused');assert.strictEqual(paused.stoppedAt,10000);
    assert(!paused.videoCommands.slice(pausedAt).includes('resume'));
    paused.audio.currentTime=async()=>({elapsed:paused.actual,total:90000});await paused.resume();
    assert.strictEqual(paused.actual,10000);assert.strictEqual(paused.state,'playing');
    // Stop/replacement invalidates a query without controlling the next video.
    const stopped=player('stop-query');let finishStopped;
    stopped.audio.currentTime=()=>new Promise(resolve=>{finishStopped=()=>resolve({elapsed:10000,total:90000});});
    const stopping=stopped.onFullAudio();await until(()=>!!finishStopped);
    await stopped.stop('stopped');const stopAt=stopped.videoCommands.length,oldGen=stopped.gen;
    finishStopped();await stopping;
    assert.strictEqual(stopped.gen,oldGen);assert.strictEqual(stopped.state,'stopped');assert(!stopped.switching);
    assert(!stopped.videoCommands.slice(stopAt).includes('resume'));
    console.log('PASS: actual clock confirmation, ignored seek retries/failure, stale event rejection, latest target, resume/buffer recovery, getter latency, pause and stop cancellation');
})().catch(error=>{console.error(error.stack||error);process.exitCode=1;})
    .then(()=>remove(root));
