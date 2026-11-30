'use strict';
// The real Python streamer, a gated HTTP CDN, and RideTube's media state machine.
const assert = require('assert'), fs = require('fs'), path = require('path'), os = require('os'), cp = require('child_process');
const create = require('../service/daemon').create;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-stream-player-'));
const root = path.resolve(__dirname, '..');
const source = path.join(dir, 'source');
const python = process.env.PYTHON || 'python3';
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(fn, ms=10000) {
    const start=Date.now();
    while (!fn()) { if (Date.now()-start > ms) throw new Error('streaming condition timed out'); await sleep(10); }
}
let d;
function player(name) {
    const daemon = create({root:path.join(dir,name),wireguardInstalled:false,backend:async()=>[],
        player:{noSetuid:true,fetchRetryMs:[],resume:false,log:()=>{}}});
    daemon.ready=Promise.resolve();
    daemon.emit=()=>{};
    daemon.audioFiles=[];daemon.seeks=[];daemon.videoCommands=[];daemon.stops=0;daemon.actual=0;
    daemon.audio.play=async file=>{
        assert(fs.existsSync(file));daemon.audioFiles.push(file);daemon.actual=0;
        setImmediate(()=>daemon.onTime({elapsed:0,total:90000}));
    };
    daemon.audio.release=async()=>{};
    daemon.audio.button=async name=>{if(name==='STOP')daemon.stops++;};
    daemon.audio.seek=async ms=>{
        assert(!daemon.tickWaiter,'seek follows the first valid audio tick');
        daemon.seeks.push(ms);daemon.actual=ms;
    };
    daemon.audio.currentTime=async()=>({elapsed:daemon.actual,total:90000});
    daemon.spawnYtdec=()=>{};
    daemon.toYtdec=command=>daemon.videoCommands.push(command);
    daemon.spawnJob=args=>{
        const option=args.indexOf('--resume-ms');
        const target=option<0 ? '0' : args[option+1];
        return cp.spawn(python,['-I','-u',path.join(__dirname,'stream_fixture.py'),source,daemon.cur.dir,target],
            {stdio:['pipe','pipe','pipe']});
    };
    daemon.setVideo(true);
    return daemon;
}
(async()=>{
    if (!process.env.FFMPEG) throw new Error('FFMPEG is required for the streaming/player integration test');
    cp.execFileSync(python,['-I','-c',
        'import sys;sys.path.insert(0,sys.argv[1]);from stream_fixture import prepare;prepare(sys.argv[2],sys.argv[3])',
        __dirname,source,process.env.FFMPEG],{timeout:50000});
    d=player('main');
    await d.play('STREAM00001','1280x720',false,0,'480');
    assert.strictEqual(d.state,'playing');assert(d.fetcher,'producer is still running at playback start');
    assert(d.head && !d.fullReady);
    assert(d.audioFiles[0].endsWith('audio.head.m4a'));
    assert(!fs.existsSync(path.join(d.cur.dir,'video.h264')));
    assert(d.fetchedMs>=6000 && d.fetchedMs<90000);
    d.onTime({elapsed:1000,total:d.head.ms});
    await d.seek(60000);
    assert(d.streamWait);assert.strictEqual(d.stoppedAt,60000);assert(d.isBuffering());
    await d.pause();
    const child=d.fetcher;
    child.stdin.end('continue\n');
    await waitFor(()=>!d.fetcher && d.fullReady);
    assert.strictEqual(d.audioFiles.length,1,'loading completion cannot undo a user pause');
    await d.resume();
    await waitFor(()=>!d.streamWait && d.seeks.includes(60000));
    assert(d.audioFiles[1].endsWith('audio.m4a'));
    d.onTime({elapsed:61000,total:90000});
    await d.pause();await d.resume();
    assert.strictEqual(d.seeks[d.seeks.length-1],61000);
    // A slow connection exhausts the video buffer: audio waits at the same clock.
    d.fetcher={};d.fetchedMs=62000;
    d.onTime({elapsed:61500,total:90000});
    assert(d.streamWait);assert.strictEqual(d.stoppedAt,61500);
    d.fetchedMs=70000;d.checkBuffering();
    await waitFor(()=>!d.streamWait);
    assert.strictEqual(d.seeks[d.seeks.length-1],61500);
    d.fetcher=null;
    // An early head -> full transition also reconnects and waits for a valid tick.
    d.head={ms:30000};d.elapsed=5000;d.stoppedAt=null;d.fullReady=false;
    await d.onFullAudio();
    assert.strictEqual(d.seeks[d.seeks.length-1],5000);
    assert.strictEqual(d.switching,false);
    // A second seek during the head/full handover must replace the pending target.
    const seekAudio=d.audio.seek;
    let releaseSeek;
    d.head={ms:30000};d.elapsed=5000;d.stoppedAt=null;d.fullReady=false;
    d.audio.seek=async ms=>{
        await seekAudio(ms);
        if(!releaseSeek)await new Promise(resolve=>{releaseSeek=resolve;});
    };
    const changing=d.onFullAudio();
    await waitFor(()=>!!releaseSeek);
    await d.seek(12000);releaseSeek();await changing;
    assert.strictEqual(d.seeks[d.seeks.length-1],12000);
    d.audio.seek=seekAudio;
    // Stopping a partially loaded second video kills its producer.
    await d.play('STREAM00002','1280x720',false,0,'480');
    const pending=d.fetcher;assert(pending);
    await d.stop('stopped');
    await waitFor(()=>pending.exitCode!==null || pending.signalCode!==null);
    assert.strictEqual(d.state,'stopped');assert.strictEqual(d.streamWait,null);
    // First open of a saved VOD: enough audio for the target, but the video CDN still blocks at 9s.
    d.opts.resume=true;
    let target=32000;
    d.positions=()=>({STREAM00003:{ms:target,done:false}});
    const opens=d.audioFiles.length;
    const starting=d.play('STREAM00003','1280x720',false,0,'480');
    await waitFor(()=>d.cur && d.cur.id==='STREAM00003' && fs.existsSync(path.join(d.cur.dir,'audio.head.m4a')) && d.pct>=70);
    assert.strictEqual(d.audioFiles.length,opens);
    assert(d.fetchedMs<target && d.pct<90);
    d.fetcher.stdin.write('video\n');
    await starting;
    await waitFor(()=>d.seeks.includes(target));
    assert(d.head.ms>=target+30000 && !d.fullReady);
    assert.strictEqual(d.audioFiles.length,opens+1);
    assert(d.audioFiles[opens].endsWith('audio.head.m4a'));
    await d.stop('stopped');

    // A saved position beyond the duration falls back to the full file and clamps the seek.
    target=150000;
    const nearEnd=d.play('STREAM00003','1280x720',false,0,'480');
    await waitFor(()=>d.fetcher && d.fetchedMs>=6000);
    d.fetcher.stdin.end('continue\n');
    await nearEnd;
    await waitFor(()=>d.seeks.includes(89000));
    assert(d.audioFiles[d.audioFiles.length-1].endsWith('audio.m4a'));

    // Cancel while the video still withholds the saved position. A late child close cannot open audio.
    await d.stop('stopped');
    target=32000;
    const beforeCancel=d.audioFiles.length;
    const preparing=d.play('STREAM00003','1280x720',false,0,'480');
    await waitFor(()=>d.state==='preparing' && d.fetcher && d.pct>=70);
    await d.stop('stopped');
    await preparing;
    assert.strictEqual(d.audioFiles.length,beforeCancel);
    assert.strictEqual(d.state,'stopped');
    console.log('PASS: saved resume waits for covering audio and video, seeks inside playable head before full audio, clamps end, cancels late producer');
    console.log('PASS: starts before tail, seeks wait for buffered data, pause survives loading, buffer underrun holds audio, head/full waits for audio tick, stop kills download');
})().catch(error=>{console.error(error);process.exitCode=1;}).then(async()=>{
    if(d){if(d.fetcher && !d.fetcher.kill)d.fetcher=null;await d.stop(null).catch(()=>{});}
    cp.execFileSync(python,['-I','-c','import shutil, sys; shutil.rmtree(sys.argv[1])',dir]);
});
