'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const EventEmitter=require('events'),Stream=require('stream');
const create=require('../../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vk-seek-recovery-'));
const next=()=>new Promise(resolve=>setImmediate(resolve));
function player(){
    const d=create({root:root,backend:async()=>[],player:{noSetuid:true,resume:false,log:()=>{}}});
    d.ytc=()=>root;d.pyzArgs=()=>[];d.ready=Promise.resolve();d.state='playing';d.ticking=true;
    d.videoOn=true;d.gen=1;d.elapsed=5000;d.total=900000;
    d.cur={id:'STREAM00001',gen:1,dir:root,durationMs:d.total};d.toYtdec=()=>{};
    let pos=0;
    d.audio.release=async()=>{};d.audio.button=async()=>{};
    d.audio.play=async()=>{pos=0;setImmediate(()=>d.onTime({elapsed:0,total:60000}));};
    d.audio.seek=async ms=>{pos=ms;};d.audio.currentTime=async()=>({elapsed:pos,total:60000});
    d.events=[];d.emit=m=>d.events.push(m);return d;
}
(async()=>{
    const d=player();d.fullReady=true;d.cur.fetchAgain=2;
    const worker=new EventEmitter();worker.stdout=new Stream.PassThrough();worker.stderr=new Stream.PassThrough();
    d.spawnJob=()=>worker;
    d.fetchVideo(d.cur.id,root,'again').catch(()=>{});
    worker.stdout.write('{"ev":"video","ms":21000}\n');await next();await d.seek(120000);
    assert(d.streamWait);worker.emit('close',1,null);await next();d.checkBuffering();
    assert.strictEqual(d.state,'error');assert.strictEqual(d.isBuffering(),false);
    assert.strictEqual(d.events.filter(x=>x.ev==='error').length,1);

    const b=player();b.head={ms:60000};b.fullReady=false;b.fetcher={};b.fetchedMs=180000;
    await b.seek(120000);assert(b.headWait);
    await b.seek(30000);await next();assert.strictEqual(b.headWait,false);
    assert.strictEqual(b.isBuffering(),false);assert.strictEqual(b.state,'playing');
    assert.strictEqual(b.elapsed,30000);assert.strictEqual(b.head.ms,60000);

    await b.seek(130000);await b.pause();await b.seek(20000);
    assert.strictEqual(b.state,'paused');assert.strictEqual(b.stoppedAt,20000);
    await b.resume();assert.strictEqual(b.elapsed,20000);assert.strictEqual(b.isBuffering(),false);
    console.log('PASS final worker exits buffering, seek back reopens the head and paused seek waits for resume');
})().catch(e=>{console.error(e);process.exitCode=1;}).then(()=>require('child_process').execFileSync('rm',['-rf','--',root]));
