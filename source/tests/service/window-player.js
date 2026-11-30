'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const Stream=require('stream'),EventEmitter=require('events');
const create=require('../../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vk-window-player-'));
const d=create({root:root,backend:async()=>[],player:{noSetuid:true,resume:true,log:()=>{}}});
const tick=()=>new Promise(resolve=>setImmediate(resolve));
async function until(fn){for(let i=0;i<180;i++){if(fn())return;await new Promise(r=>setTimeout(r,5));}throw Error('timed out');}
const jobs=[],files=[],seeks=[],states=[];
d.ready=Promise.resolve();d.emit=m=>states.push(m);
d.spawnYtdec=()=>{};d.toYtdec=()=>{};d.ytc=()=>root;d.pyzArgs=()=>[];
d.setVideo(true);d.audio.button=async()=>{};d.audio.release=async()=>{};
let clock=0,clockTotal=36200;
d.audio.play=async file=>{
    files.push(file);clock=0;
    // Each published prefix is a different closed file with its own duration.
    clockTotal=d.head?d.head.ms-(d.cur.audioOrigin||0)+200:clockTotal;
    setImmediate(()=>d.onTime({elapsed:0,total:clockTotal}));
};
d.audio.seek=async ms=>{seeks.push(ms);clock=ms;};d.audio.currentTime=async()=>({elapsed:clock,total:clockTotal});
function event(c,m){c.stdout.write(JSON.stringify(m)+'\n');}
d.spawnJob=args=>{
    assert(args.includes('--window'));const c=new EventEmitter();c.stdout=new Stream.PassThrough();c.stderr=new Stream.PassThrough();
    c.exitCode=null;c.signalCode=null;c.kill=()=>{c.signalCode='SIGTERM';c.emit('exit',null,'SIGTERM');c.emit('close',null,'SIGTERM');};
    const at=args.includes('--resume-ms')?Number(args[args.indexOf('--resume-ms')+1]):0;
    jobs.push({c,at,dir:d.cur.dir});
    setImmediate(()=>{
        const base=at?Math.floor(at/6000)*6000:0;
        event(c,{ev:'meta',duration_s:14400});
        event(c,{ev:'window',indexed:true,audioOriginMs:base,videoOriginMs:base+80});
        event(c,{ev:'audio_head',ms:base+36000});event(c,{ev:'video',ms:base+90000});
    });
    return c;
};
(async()=>{
    const id='STREAM00001';d.positions=()=>({});
    await d.play(id,'640x360',false,0,'480');await tick();
    assert.strictEqual(jobs.length,1);assert.strictEqual(jobs[0].at,0);
    await d.seek(7213000);await until(()=>seeks.includes(1000));
    assert.strictEqual(jobs.length,2);assert.strictEqual(jobs[1].at,7213000);
    assert.notStrictEqual(jobs[1].dir,jobs[0].dir);assert(fs.existsSync(jobs[1].dir));
    d.onTime({elapsed:2600,total:36200});assert.strictEqual(d.elapsed,7214600);assert.strictEqual(d.total,14400000);
    await d.seek(7219000);assert.strictEqual(seeks.slice(-1)[0],7000);
    event(jobs[1].c,{ev:'audio_head',ms:7284000});await tick();
    assert.strictEqual(d.head.ms,7248000,'open inode still has its own length');
    await d.seek(7255000);assert.strictEqual(seeks.slice(-1)[0],43000);assert.strictEqual(d.elapsed,7255000);
    assert.strictEqual(d.head.ms,7284000);
    await d.seek(600000);await until(()=>jobs.length===3 && !d.restart);assert.strictEqual(jobs[2].at,600000);
    assert(!fs.existsSync(jobs[1].dir));await d.stop('idle');assert(!fs.existsSync(jobs[2].dir));
    console.log('PASS absolute duration/position, relative native seeks, projected prefix, backwards suffix restart and cleanup');
})().catch(e=>{console.error(e);process.exitCode=1;}).then(()=>require('child_process').execFileSync('rm',['-rf','--',root]));
