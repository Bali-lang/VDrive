'use strict';
const fs=require('fs'),net=require('net'),os=require('os'),path=require('path'),assert=require('assert');
const U=require('../service/util'),create=require('../service/daemon').create,UI=require('./test_ui');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'ym-release-')),socketPath=path.join(root,'ctl.sock');
const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const testForeign=process.argv.indexOf('--foreign')>=0;
let service,ui,video,unblock,started;
async function until(test){
    const end=Date.now()+6000;
    while(!test()){if(Date.now()>end)throw new Error('test deadline');await wait(8);}
}
function client(){
    const socket=net.createConnection(socketPath),events=[];let text='';
    socket.setEncoding('utf8');socket.on('data',part=>{
        text+=part;let at;
        while((at=text.indexOf('\n'))>=0){events.push(JSON.parse(text.slice(0,at)));text=text.slice(at+1);}
    });
    return {socket,events,send:msg=>socket.write(JSON.stringify(msg)+'\n')};
}
(async()=>{
    const app=UI.harness();
    app.visible(true);app.visible(false);app.visible(false);app.visible(true);
    assert.strictEqual(app.commands.filter(c=>c.cmd==='release_audio').length,0,'hiding the screen preserves background playback');
    app.close();assert.strictEqual(app.commands.filter(c=>c.cmd==='release_audio').length,1,'closing the application still releases its audio');

    // Valid MPEG-1 Layer III silence, 128 kbit/s at 44100 Hz.
    const frame=Buffer.alloc(417);Buffer.from([255,251,144,196]).copy(frame);
    const media=Buffer.concat(Array.from({length:400},()=>frame)),file=path.join(root,'speaker.pcm');
    let hold=false,fail=false,handoffs=0,advancing=true,state='PLAYER_STATE_PLAY',elapsed=0,disconnected=0,abandoned=0;
    let fileName='first.mp4',gap=false;
    const probe=async()=>{
        if(state===null)return null;
        if(state==='PLAYER_STATE_PLAY')return {state,playing:true,path:fileName,elapsed:advancing?++elapsed:elapsed,total:90000};
        return {state,playing:false,path:fileName};
    };
    const route={connId:null,birth:0,lost:async()=>gap,init:async()=>{},owns:async()=>route.connId!==null,
        abandon:()=>{route.connId=null;abandoned++;},connect:async()=>{if(route.connId===null){route.connId=7;route.birth++;}},release:async()=>{
            if(route.connId!=null)disconnected++;
            if(route.connId!==null && hold){started();await new Promise(r=>{unblock=r;});}
            if(!fail)route.connId=null;
        }};
    U.mkdir(path.join(root,'state'),0o700);
    U.write(path.join(root,'state/account.json'),{uid:'37',access_token:'fixture',expires_at:Date.now()+3600000});
    service=create({root,socket:socketPath,streaming:true,noSetuid:true,log:()=>{},handoff:async()=>{handoffs++;},
        pcmOptions:{python:'python3',pcmSink:'file:'+file,pcmRoute:route,playbackProbe:testForeign?probe:undefined,playbackInterval:20},backend:async(method,args)=>{
            assert.strictEqual(method,'stream');fs.writeFileSync(args.path,media);U.write(args.path+'.done',{});
            return {bytes:media.length,durationMs:10448,source:{codec:'mp3',quality:'nq'}};
        }});
    await service.start();ui=client();ui.send({cmd:'hello'});await until(()=>ui.events.some(e=>e.ev==='hello'));
    video=client();const player=service.player;
    const play={cmd:'play',items:[{type:'track',id:'1',durationMs:10448}],index:0};
    if(testForeign){
        await service.handle(play);
        assert.strictEqual(player.state,'error');assert(!player.audio.child);assert.strictEqual(route.connId,null);
        assert.strictEqual(disconnected,0);assert(player.error.includes('занят'));
        state=null;await service.handle(play);
        assert.strictEqual(player.state,'error');assert.strictEqual(route.birth,0,'unreadable getter cannot acquire AM');

        for(const initial of ['PLAYER_STATE_UNKNOWN','PLAYER_STATE_PAUSE','PLAYER_STATE_PLAY']){
            state=initial;advancing=false;const old=disconnected;
            await service.handle(play);assert.strictEqual(player.state,'playing',initial);
            await service.handle({cmd:'pause'});assert.strictEqual(player.state,'paused');
            assert(!player.audio.child);assert.strictEqual(route.connId,null,initial);
            assert.strictEqual(disconnected,old+1,'one release for '+initial);
        }
        // A changed file invalidates the pre-session cached PLAY, even if its
        // duration and elapsed time match. A known PAUSE later authorizes cleanup.
        await service.handle(play);fileName='changed.mp4';await wait(60);
        video.send({cmd:'release_audio',rid:'different-file'});
        await until(()=>video.events.some(e=>e.ev==='error' && e.rid==='different-file'));
        assert.strictEqual(route.connId,7);assert(!player.audio.child);
        state='PLAYER_STATE_PAUSE';await until(()=>route.connId===null);

        state='PLAYER_STATE_STOP';await service.handle(play);assert.strictEqual(player.state,'playing');
        const beforeTakeover=disconnected;state='PLAYER_STATE_PLAY';advancing=true;
        await until(()=>player.state==='paused' && !player.audio.child && route.connId===null);
        assert.strictEqual(abandoned,1);assert.strictEqual(disconnected,beforeTakeover);
        const paused=player.elapsed;state='PLAYER_STATE_STOP';advancing=false;await wait(60);assert.strictEqual(player.state,'paused');
        await service.handle({cmd:'resume'});assert.strictEqual(player.state,'playing');assert(player.elapsed>=paused-30);
        gap=true;await until(()=>player.state==='paused' && !player.audio.child && route.connId===null);
        assert.strictEqual(disconnected,beforeTakeover,'never disconnect a replacement or lost route');gap=false;

        await service.handle({cmd:'resume'});
        state=null;video.send({cmd:'release_audio',rid:'unreadable'});
        await until(()=>video.events.some(e=>e.ev==='error' && e.rid==='unreadable' && e.code==='AUDIO_RELEASING'));
        assert(!player.audio.child);assert.strictEqual(route.connId,7);
        // Hold the old disconnect in the driver while the user explicitly resumes.
        const entry=new Promise(r=>{started=r;});hold=true;state='PLAYER_STATE_STOP';await entry;
        const resume=service.handle({cmd:'resume'});const birth=route.birth;await wait(40);
        assert.strictEqual(route.birth,birth,'new AM connect waits for pending old native disconnect');
        hold=false;unblock();await resume;
        assert.strictEqual(player.state,'playing');assert.strictEqual(route.birth,birth+1);assert.strictEqual(route.connId,7);
        const stable=disconnected;await wait(80);
        assert.strictEqual(disconnected,stable,'old retry cannot disconnect a newer reused ID');
        state=null;video.send({cmd:'release_audio',rid:'temporary-read'});
        await until(()=>video.events.some(e=>e.ev==='error' && e.rid==='temporary-read'));
        state='PLAYER_STATE_PAUSE';await until(()=>route.connId===null);
        assert.strictEqual(player.state,'paused');assert(!player.audio.child);
        console.log('PASS: new E_OK route paired with stable UNKNOWN/PAUSE/cached PLAY, changed native file, foreign progress and AM gap, failed getter before/after connect, bounded automatic retry, resumed route with recycled ID');
        return;
    }
    await service.handle(play);
    await until(()=>player.state==='playing' && player.elapsed>120);
    const entry=new Promise(r=>{started=r;});hold=true;
    video.send({cmd:'release_audio',rid:'video-1'});
    await entry;assert.strictEqual(player.audio.child,null);assert.strictEqual(player.state,'paused');
    assert(!video.events.some(e=>e.ev==='audio_released'));hold=false;unblock();
    await until(()=>video.events.some(e=>e.ev==='audio_released' && e.rid==='video-1'));
    assert(!ui.events.some(e=>e.ev==='audio_released'));assert.strictEqual(route.connId,null);
    const pausedAt=player.elapsed,bytes=fs.statSync(file).size;
    await wait(100);assert.strictEqual(fs.statSync(file).size,bytes);assert(pausedAt>0);
    await service.handle({cmd:'resume'});assert.strictEqual(player.state,'playing');assert(player.elapsed>=pausedAt-30);
    assert.strictEqual(handoffs,2);
    assert.strictEqual(player.item().id,'1');
    ui.socket.destroy();await until(()=>player.state==='paused' && !player.audio.child && route.connId===null);
    await service.handle({cmd:'resume'});
    fail=true;video.send({cmd:'release_audio',rid:'video-2'});
    await until(()=>video.events.some(e=>e.ev==='error' && e.code==='AUDIO_RELEASING' && e.rid==='video-2'));
    assert(!video.events.some(e=>e.ev==='audio_released' && e.rid==='video-2'));
    fail=false;
    await service.handle({cmd:'release_audio'});
    console.log('PASS: UI hide preserves music, close releases audio, real PCM worker exits, private release acknowledgement after AM readback, failure, position-preserving resume and UI crash with another IPC client');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).then(async()=>{
    if(unblock)unblock();if(video)video.socket.destroy();if(ui)ui.socket.destroy();if(service)await service.close();U.remove(root);
});
