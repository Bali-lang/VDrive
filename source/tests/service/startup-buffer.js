'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const {EventEmitter}=require('events'),{PassThrough}=require('stream');
const create=require('../../service/daemon').create;
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vk-queue-startup-'));
const later=ms=>new Promise(r=>setTimeout(r,ms));
async function until(check){for(let i=0;i<400;i++){if(check())return;await later(5);}throw Error('clock did not settle');}
async function test(video,seek,identical){
    const d=create({root:path.join(dir,[video,seek,identical].join('-')),backend:async()=>[],
        player:{noSetuid:true,resume:false,fetchRetryMs:[],log:()=>{}}});
    d.ready=Promise.resolve();d.positions=()=>({});let decoders=0;d.spawnYtdec=()=>{decoders++;};d.toYtdec=()=>{};
    let clock=0,worker;const opened=[],states=[];
    d.emit=m=>{if(m.ev==='state')states.push(m);};
    d.audio.release=async()=>{};d.audio.button=async()=>{};
    d.audio.play=async f=>{opened.push(path.basename(f));clock=0;setImmediate(()=>d.onTime({elapsed:0,total:30000}));};
    d.audio.seek=async n=>{clock=n;};d.audio.currentTime=async()=>({elapsed:clock,total:90000});
    d.spawnJob=()=>{
        worker=new EventEmitter();worker.stdout=new PassThrough();worker.stderr=new PassThrough();
        worker.kill=()=>{worker.signalCode='SIGTERM';worker.emit('close',null,'SIGTERM');};return worker;
    };
    const msg=m=>worker.stdout.write(JSON.stringify(m)+'\n');
    d.setVideo(video);const playing=d.play('START000001','1280x720',false,0,'480');
    await until(()=>worker);msg({ev:'meta',duration_s:90});msg({ev:'window',indexed:true,audioOriginMs:0,videoOriginMs:80});
    msg({ev:'audio_head',ms:30000});await later(30);
    if(!video)assert.deepStrictEqual(opened,['audio.head.m4a'],'background audio starts before the first video bytes');
    else assert.deepStrictEqual(opened,[],'the visible decoder still needs six seconds of pictures');
    assert.strictEqual(decoders,0,'decoder waits for a published video index');
    msg({ev:'video',ms:80000});await playing;assert.strictEqual(decoders,1);d.onTime({elapsed:850,total:30000});
    msg({ev:'audio_ready',ms:identical?30000:90000});await later(25);
    if(identical){
        assert.strictEqual(d.head,null);
        assert.deepStrictEqual(opened,['audio.head.m4a']);
    }else{
        await until(()=>!d.switching && opened.length===2);
        assert.strictEqual(opened[1],'audio.m4a');
        assert.strictEqual(clock,850,'a ready full file switches immediately at the current position');
        if(seek){await d.seek(43000);assert.strictEqual(clock,43000);}
        d.onTime({elapsed:29000,total:90000});
        assert.strictEqual(opened.length,2,'crossing the old head boundary does not reopen the full file');
    }
    assert(!states.some(m=>m.buffering && m.state==='preparing'));
    await d.stop('idle');
}
(async()=>{await test(false,false,false);await test(true,true,false);await test(false,false,true);
    console.log('PASS cold hidden audio before video, visible picture gate, full arrival at the playhead, no second switch at the prefix boundary, seek beyond prefix and complete prefix');})()
.catch(e=>{console.error(e);process.exitCode=1;}).then(()=>require('child_process').execFileSync('rm',['-rf','--',dir]));
