'use strict';
// Only the native SOME/IP peer and the download are fixtures. The player,
// fragment writer, decoder duration, route checks and confirmation loop are real.
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path'), cp = require('child_process');
const U = require('../service/util'), Player = require('../service/player').Player;
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-seek-')), ffmpeg = process.env.FFMPEG || 'ffmpeg';
const source = path.join(dir,'source.mp3'), cache = path.join(dir,'cache'), ops = [], log = [];
let route = null, native = null, stale = [], ignoreNext = false;
function duration(file) {
    const pcm = cp.execFileSync(ffmpeg,['-nostdin','-v','error','-i',file,'-ac','1','-ar','44100','-f','s16le','pipe:1'],{maxBuffer:2<<20});
    return Math.round(pcm.length * 1000 / 88200);
}
function clock() { return {elapsed:Date.now()-native.at,total:native.duration}; }
const binding = {buildProxy:async(d,instance)=>({
    init:async()=>{},isAvailable:async()=>true,subscribe:async()=>{},
    getValue:async name=>{
        if(name==='listOfMainConnections')return {list:route?[route]:[]};
        if(name==='playerState')return {state:native?1:2};
        if(name==='currentItemTime')return {time:stale.length?stale.shift():clock()};
        throw new Error('unexpected getter '+name);
    },
    callMethod:async(name,args)=>{
        ops.push(name);
        if(instance==='1' && name==='connect'){
            route=Object.assign({mainConnectionID:7,connectionState:'CS_CONNECTED'},args);
            return {amError:'E_OK',mainConnectionID:7};
        }
        if(instance==='1' && name==='disconnect'){route=null;return {amError:'E_OK'};}
        assert.strictEqual(instance,'OapGenericMedia');
        if(name==='sendButtonEvent'){
            assert.deepStrictEqual(args,{button:'STOP',action:'PRESS'});
            return {EntError:'OK'}; // firmware accepts STOP; playerState remains PLAY
        }
        assert.strictEqual(name,'playFile');
        if(!ignoreNext){
            if(native)stale=[clock(),clock()];
            native={file:args.path,duration:duration(args.path),at:Date.now()};
        }
        return {EntError:'OK'};
    }
})};
(async()=>{
    cp.execFileSync(ffmpeg,['-nostdin','-v','error','-f','lavfi','-i','sine=frequency=440:duration=9','-c:a','libmp3lame','-q:a','4',source]);
    const total=duration(source);
    U.mkdir(cache,0o700);
    const player=new Player({cacheDir:cache,uid:()=>process.getuid(),cancel:()=>{},emit:()=>{},quality:()=>'nq',handoff:async()=>{},log:s=>log.push(s),
        audioOptions:{someip:binding,srcGen:dir,catalog:path.join(dir,'absent'),etcDir:dir,availWaitMs:100,
            audioStartWaitMs:620,audioSeekPollMs:15,log:s=>log.push(s)},
        call:async(method,args)=>{
            if(method==='download'){fs.copyFileSync(source,args.path);return {durationMs:total};}
            assert.strictEqual(method,'segment');
            const script='import json,sys; sys.path.insert(0,sys.argv[1]); from mp3 import prepare; print(json.dumps(prepare(sys.argv[2],sys.argv[3],int(sys.argv[4]))))';
            return JSON.parse(cp.execFileSync('python3',['-B','-c',script,path.resolve(__dirname,'../service'),args.source,args.path,String(args.ms)]));
        }});
    await player.play([{type:'track',id:'1',durationMs:total}],0);
    assert.strictEqual(player.state,'playing',player.error);
    const first=native.file;
    await player.seek(3600);
    assert.strictEqual(player.state,'playing',player.error);
    assert.notStrictEqual(native.file,first);assert(native.duration<total-3000);
    assert(player.elapsed>=3600 && player.elapsed<4000);
    assert(log.some(s=>s.includes('replacement=duration')));
    await player.seek(0);
    await player.seek(0); // same path and duration; the new clock actually resets
    assert.strictEqual(player.state,'playing',player.error);
    assert.strictEqual(native.file,first);assert(log.some(s=>s.includes('replacement=clock reset')));
    assert.strictEqual(ops.filter(s=>s==='connect').length,1);
    assert.strictEqual(ops.filter(s=>s==='sendButtonEvent'||s==='disconnect').length,0);
    ignoreNext=true; // current path absent, old clock near zero and advancing, spurious OK
    await player.seek(0);
    assert.strictEqual(player.state,'error');assert(/BMW не подтвердил запуск/.test(player.error));
    assert.deepStrictEqual(ops.slice(-3),['playFile','sendButtonEvent','disconnect'],'STOP is only cleanup after failed verification');
    assert.strictEqual(await player.audio.currentState(),'PLAYER_STATE_PLAY','STOP ACK does not imply the getter changed');
    await player.stop();
    console.log('PASS: actual VBR MP3 seek on retained route with sticky PLAY, old getter samples, verified restart and rejected silent ACK');
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>U.remove(dir));
