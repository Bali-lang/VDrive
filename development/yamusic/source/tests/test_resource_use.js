'use strict';
const assert=require('assert'), fs=require('fs'), os=require('os'), path=require('path'), crypto=require('crypto');
const ui=require('./test_ui'), Offline=require('../service/offline').Offline, U=require('../service/util');
const create=require('../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'ym-resource-'));
async function checkDisk(){
    const worker=path.join(root,'worker.js');
    fs.writeFileSync(worker,"process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(Buffer.alloc(230400,27)));");
    const app=create({root,noSetuid:true,imageWorker:worker,log:()=>{},backend:async()=>'fixture-public-jpeg'});
    const dir=path.join(root,'artwork'), pixels=Buffer.alloc(230400,27);
    const file=url=>path.join(dir,crypto.createHash('sha256').update(url).digest('hex')+'.rgba');
    const limit=Math.floor(100*1048576/pixels.length);
    for(let i=0;i<limit;i++){
        const name=file(String(i));
        fs.writeFileSync(name,'');fs.truncateSync(name,pixels.length);
        fs.utimesSync(name,1000000000+i,1000000000+i);
    }
    const original=fs.readdirSync;
    let scans=0;
    fs.readdirSync=function(name){if(name===dir)scans++;return original.apply(this,arguments);};
    const request=url=>app.handle({cmd:'cover',id:url,url});
    try{
        await request('0'); // Touch an old disk entry before initial indexing.
        for(let i=0;i<5;i++)assert(await request('new'+i)===pixels.toString('base64'),'cover bytes survive encoding');
        assert.strictEqual(scans,1);
        assert.strictEqual(original(dir).length,limit);
        assert(fs.existsSync(file('0')) && !fs.existsSync(file('5')));
        assert(fs.readFileSync(file('new4')).equals(pixels));
        await app.handle({cmd:'clear_cache'});
        assert.strictEqual(original(dir).length,0);
        await request('fresh');assert.deepStrictEqual(original(dir),[path.basename(file('fresh'))]);
    }finally{fs.readdirSync=original;await app.close();}
}
function checkFrames(){
    let frames=0;const h=ui.harness({onCanvas:()=>frames++});
    try{
        h.emit({ev:'player',state:'playing',item:ui.track(1),index:0,total:180000,elapsed:1000});
        h.actions.nav('settings');h.frame();
        const before=frames;
        for(let i=0;i<20;i++){h.emit({ev:'time',elapsed:1000,total:180000});h.frame();}
        assert.strictEqual(frames,before);
        h.emit({ev:'time',elapsed:2000,total:180000});h.frame();assert.strictEqual(frames,before+1);
        h.advance(61000);h.frame();assert.strictEqual(frames,before+2);
        h.actions.openPlayer();h.frame();const playerFrames=frames;
        h.advance(250);h.frame();assert(frames>playerFrames);
    }finally{h.close();}
}
(async()=>{
    const prefs={mode:'offline',enabled:true};
    assert.strictEqual(Offline.prototype.preferences.call({refreshScope:()=>({prefs})}),prefs);
    assert.strictEqual(Offline.prototype.preferences.call({refreshScope:()=>null}).mode,'online');
    checkFrames();await checkDisk();console.log('PASS: offline mode, selective frames, minute rollover and bounded disk artwork LRU');
})().catch(err=>{console.error(err.stack);process.exitCode=1;}).then(()=>U.remove(root));
