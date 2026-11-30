'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const create=require('../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vk-buffer-races-'));
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(fn){for(let i=0;i<500;i++){if(fn())return;await sleep(5);}throw new Error('race test timed out');}
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r;});return{promise,resolve};}
function player(name){
 const d=create({root:path.join(root,name),wireguardInstalled:false,backend:async()=>[],player:{noSetuid:true,log:()=>{}}});
 d.emit=()=>{};d.state='playing';d.ticking=true;d.videoOn=true;d.gen=1;d.total=90000;d.elapsed=5000;
 d.head={ms:60000};d.fullReady=false;d.cur={id:'STREAM00001',dir:root,durationMs:90000};
 d.paths=[];d.videoCommands=[];d.seeks=[];d.releases=0;
 d.toYtdec=command=>d.videoCommands.push(command);
 d.audio.button=async()=>{};d.audio.release=async()=>{d.releases++;};
 d.actual=0;
 d.audio.play=async file=>{d.actual=0;d.paths.push(file);setImmediate(()=>d.onTime({elapsed:0,total:90000}));};
 d.audio.seek=async ms=>{d.seeks.push(ms);d.actual=ms;};
 d.audio.currentTime=async()=>({elapsed:d.actual,total:90000});
 return d;
}
(async()=>{
 // Full audio arrives while the buffer recovery has already opened the head.
 const d=player('ready-during-recovery'),opening=deferred();
 d.fetcher={};d.fetchedMs=5000;
 const play=d.audio.play;
 d.audio.play=async file=>{if(file.endsWith('audio.head.m4a'))await opening.promise;return play(file);};
 await d.seek(20000);d.fetchedMs=30000;d.checkBuffering();
 await until(()=>d.streamWait && d.streamWait.recovering);
 d.onFullAudio();assert(d.head,'in-flight head remains identified until its handover');
 opening.resolve();
 await until(()=>!d.streamWait && !d.switching && d.paths.some(file=>file.endsWith('audio.m4a')));
 assert(d.paths[0].endsWith('audio.head.m4a'));assert.strictEqual(d.head,null);
 // A stopped/replaced play cannot release the next video's audio connection.
 const stale=player('stale-switch'),stopping=deferred();
 stale.audio.button=()=>stopping.promise;
 const switchOld=stale.onFullAudio();stale.gen++;stopping.resolve();await switchOld;
 assert.strictEqual(stale.releases,0);
 // Pause during the full-file seek leaves STOP + its position, so resume reconnects.
 const paused=player('pause-during-seek'),seeking=deferred();let entered=false;
 const seek=paused.audio.seek;
 paused.audio.seek=async ms=>{entered=true;await seeking.promise;return seek(ms);};
 const switchPaused=paused.onFullAudio();await until(()=>entered);
 await paused.pause();const afterPause=paused.videoCommands.length;
 seeking.resolve();await switchPaused;
 assert.strictEqual(paused.state,'paused');assert.strictEqual(paused.stoppedAt,5000);
 assert(!paused.videoCommands.slice(afterPause).includes('resume'));
 paused.audio.seek=seek;await paused.resume();
 assert.strictEqual(paused.paths.length,2);assert.strictEqual(paused.seeks[paused.seeks.length-1],5000);
 // A new seek during recovery belongs to the buffer controller, including
 // targets past the end of the currently opened audio prefix.
 const moved=player('seek-outside-recovering-head'),reading=deferred();let readingHead=false;
 moved.head={ms:30000};moved.fetcher={};moved.fetchedMs=5000;
 const clock=moved.audio.currentTime;
 moved.audio.currentTime=async()=>{readingHead=true;await reading.promise;return clock();};
 await moved.seek(20000);moved.fetchedMs=30000;moved.checkBuffering();await until(()=>readingHead);
 await moved.seek(50000);reading.resolve();
 await until(()=>moved.streamWait && !moved.streamWait.recovering && !moved.switching);
 assert.strictEqual(moved.state,'playing');assert.strictEqual(moved.streamWait.ms,50000);
 assert(!moved.seeks.includes(50000),'an unavailable target must not be sought in a 30-second prefix');
 moved.audio.currentTime=clock;moved.fetchedMs=60000;moved.onFullAudio();
 await until(()=>!moved.streamWait && !moved.switching);
 assert.strictEqual(moved.actual,50000);assert(moved.paths.slice(-1)[0].endsWith('audio.m4a'));
 const movingPaused=player('paused-new-buffer-target'),pausedRead=deferred();let pausedReading=false;
 movingPaused.head={ms:30000};movingPaused.fetcher={};movingPaused.fetchedMs=5000;
 const pausedClock=movingPaused.audio.currentTime;
 movingPaused.audio.currentTime=async()=>{pausedReading=true;await pausedRead.promise;return pausedClock();};
 await movingPaused.seek(20000);movingPaused.fetchedMs=30000;movingPaused.checkBuffering();await until(()=>pausedReading);
 await movingPaused.seek(50000);await movingPaused.pause();pausedRead.resolve();
 await until(()=>movingPaused.streamWait && !movingPaused.streamWait.recovering && !movingPaused.switching);
 assert.strictEqual(movingPaused.state,'paused');assert.strictEqual(movingPaused.streamWait.ms,50000);
 movingPaused.audio.currentTime=pausedClock;movingPaused.fetchedMs=60000;movingPaused.onFullAudio();
 await movingPaused.resume();await until(()=>!movingPaused.streamWait && !movingPaused.switching);
 assert.strictEqual(movingPaused.actual,50000);
 // Quick pause/resume must reopen after the pause STOP has completed,
 // even when a stopped decoder still reports the requested position.
 const quick=player('quick-pause-resume'),query=deferred(),stopDone=deferred();let queried=false,running=false;
 const quickPlay=quick.audio.play,quickClock=quick.audio.currentTime;
 quick.audio.play=async file=>{running=true;return quickPlay(file);};
 quick.audio.button=async()=>{running=false;if(quick.paused)await stopDone.promise;};
 quick.audio.currentTime=async()=>{if(!queried){queried=true;await query.promise;}return quickClock();};
 const reopening=quick.onFullAudio();await until(()=>queried);
 const pauseDone=quick.pause();await quick.resume();query.resolve();
 await sleep(20);assert.strictEqual(quick.paths.length,1,'reconnect waits for the pending pause STOP');
 stopDone.resolve();await pauseDone;await reopening;
 assert.strictEqual(quick.paths.length,2);assert(running,'resume must restart audio, not just video');
 assert.strictEqual(quick.state,'playing');assert.strictEqual(quick.stoppedAt,null);
 console.log('PASS: audio-ready recovery, stale generations, pause during seek, new seek past recovering prefix and quick pause/resume with delayed STOP');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
