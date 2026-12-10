'use strict';
// Real FLAC files and fallback worker, synthetic BMW/AudioManager responses.
const fs=require('fs'),path=require('path'),cp=require('child_process'),assert=require('assert'),crypto=require('crypto');
const fixture=require('./test_native_player'),U=require('../service/util');
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const ffmpeg=process.env.FFMPEG||'ffmpeg',python=process.env.PYTHON||'/usr/bin/python3';
const source=path.join(fixture.root,'original.flac');
cp.execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','sine=frequency=733:sample_rate=96000:duration=2.3','-ac','2','-sample_fmt','s32','-c:a','flac',source]);
const original=fs.readFileSync(source),originalHash=sha(original);
const track={type:'track',id:'11',title:'Real FLAC',durationMs:2300},info={codec:'flac',quality:'lossless',requestedQuality:'lossless',losslessRequested:true,fallback:false,sampleRate:96000,bitsPerSample:24,channels:2};
let f,app,flipAfterWav=false;
async function backend(method,args){
    if(method==='download'){
        f.calls.push(['download-quality',args.quality]);fs.writeFileSync(args.path,original);
        f.durations.set(path.join(path.dirname(args.path),'audio.flac'),2300);
        return {bytes:original.length,durationMs:2300,source:Object.assign({},info)};
    }
    if(method==='flac_prepare'){
        f.calls.push(['flac_prepare',args.ms]);
        const value=await new Promise((resolve,reject)=>{
            const child=cp.execFile(python,['-I',path.join(__dirname,'../service/backend.py')],{cwd:'/',env:{},maxBuffer:1048576},(error,text)=>{
                if(error)return reject(error);try{const result=JSON.parse(text);if(!result.ok)throw new Error(result.error);resolve(result.result);}catch(e){reject(e);}
            });
            child.stdin.end(JSON.stringify(Object.assign({method},args)));
        });
        f.durations.set(args.path,value.durationMs);
        if(flipAfterWav){f.s.path='/peer/new-playback-during-fallback.m4a';f.s.state='PLAYER_STATE_PLAY';}
        return value;
    }
    throw new Error('unexpected lossless backend '+method);
}
async function setup(){f=await fixture.harness({initialQuality:'lossless',backend});app=f.service;app.player.audio.opts.nativeSeekWaitMs=80;return app;}
(async()=>{
    await setup();assert.strictEqual(app.settings.quality,'lossless');assert.deepStrictEqual(app.hello().availableQualities,['nq','lossless']);
    await app.handle({cmd:'play',items:[track],index:0});assert.strictEqual(app.player.state,'playing',app.player.error);
    assert.strictEqual(app.player.source.codec,'flac');assert(app.player.media.path.endsWith('.flac'));
    assert(!f.calls.some(c=>c[0]==='flac_prepare'),'supported native FLAC plays directly without WAV conversion');
    await app.handle({cmd:'seek',ms:1000});assert.strictEqual(app.player.state,'playing',app.player.error);
    assert(app.player.elapsed>=750);assert(app.player.media.path.endsWith('.flac'));
    assert(!f.calls.some(c=>c[0]==='flac_prepare'),'working native FLAC seek keeps the original file');
    f.s.ignoreSeek=true;await app.handle({cmd:'seek',ms:1100});assert.strictEqual(app.player.state,'playing',app.player.error);
    assert(app.player.media.path.endsWith('.wav'));assert.strictEqual(app.player.media.sampleRate,96000);assert.strictEqual(app.player.media.bitsPerSample,24);
    assert(f.calls.some(c=>c[0]==='flac_prepare'&&c[1]===1100),'ignored native seek invokes the lossless reserve');
    assert.strictEqual(app.player.source.codec,'flac','the received source stays FLAC');
    await app.close();app=null;

    await setup();f.s.rejectFlac=true;
    await app.handle({cmd:'play',items:[track],index:0});assert.strictEqual(app.player.state,'playing',app.player.error);
    assert(app.player.media.path.endsWith('.wav'));
    const plays=f.calls.filter(c=>c[0]==='playFile');assert(plays[0][1].path.endsWith('.flac')&&plays[1][1].path.endsWith('.wav'),'FLAC is attempted before WAV on rejecting firmware');
    assert(!f.calls.some(c=>c[0]==='download-quality'),'cold cache reuses the original FLAC');
    const cached=Array.from(app.player.files.values())[0];assert.strictEqual(sha(fs.readFileSync(cached.path)),originalHash);
    await app.close();app=null;

    await setup();f.s.rejectFlac=true;flipAfterWav=true;
    await app.handle({cmd:'play',items:[track],index:0});await app.player.chain;
    assert.strictEqual(app.player.state,'paused','another native file appearing during conversion cancels the fallback');
    assert(!f.calls.some(c=>c[0]==='playFile'&&c[1].path.endsWith('.wav')),'no WAV may replace the new player');
    assert.strictEqual(f.s.path,'/peer/new-playback-during-fallback.m4a');
    assert(!require.cache[require.resolve('../service/pcm_audio')],'the PCM/ALSA playback backend is not loaded');
    await app.close();app=null;
    console.log('PASS: native FLAC first, native seek first, exact-format WAV only after rejection/ignored seek, cold original FLAC cache, cancelled foreign takeover; HOST fixtures');
})().catch(error=>{console.error(error.stack);if(app)console.error(JSON.stringify(app.player.snapshot()));process.exitCode=1;})
    .then(async()=>{if(app)await app.close();U.remove(fixture.root);});
