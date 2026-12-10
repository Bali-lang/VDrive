'use strict';
// Mixed real FLAC/MP3 PCM queue, growing FLAC start and persistent cold replay.
const fs=require('fs'),os=require('os'),path=require('path'),cp=require('child_process'),assert=require('assert');
const U=require('../service/util'),create=require('../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-flac-stream-')),logs=[],heard=path.join(root,'mixed.pcm');
const delay=ms=>new Promise(r=>setTimeout(r,ms)),ffmpeg=process.env.FFMPEG||'/tmp/vkvideo-dev/ffmpeg';
const items=[1,2,3].map(n=>({type:'track',id:String(n),title:'Трек '+n,artist:'Тест',available:true,durationMs:n===1?4000:1200}));
const sources={},metadata={},events=[],calls=[];let app,releaseTail,finished=false;
const tail=new Promise(r=>{releaseTail=r;});
const route={connId:null,connects:0,init:async()=>{},owns:async()=>route.connId!==null,
    connect:async()=>{if(route.connId===null){route.connId=12;route.connects++;}},release:async()=>{route.connId=null;}};
async function until(test){const end=Date.now()+12000;while(!test()){if(Date.now()>end)throw new Error('Mixed FLAC queue timed out: '+logs.slice(-10).join('\n'));await delay(5);}}
function options(output,backend){return {root,streaming:true,noSetuid:true,backend,emit:e=>events.push(e),log:t=>logs.push(t),handoff:async()=>{},freeBytes:()=>4*1024*1048576,
    pcmOptions:{python:'python3',pcmSink:'file:'+output,pcmRoute:route}};}
(async()=>{
    U.mkdir(path.join(root,'state'),0o700);U.mkdir(path.join(root,'conf'),0o711);
    U.write(path.join(root,'state/account.json'),{uid:'99',access_token:'fixture',expires_at:Date.now()+3600000},0o600);U.write(path.join(root,'conf/config.json'),{quality:'lossless'});
    for(const item of items){
        const flac=item.id!=='2',rate=item.id==='1'?44100:item.id==='3'?96000:48000;
        const file=path.join(root,item.id+(flac?'.flac':'.mp3'));
        const args=['-v','error','-f','lavfi','-i','sine=frequency='+(500+Number(item.id)*100)+':sample_rate='+rate+':duration='+item.durationMs/1000,'-ac','2'];
        args.push(...(flac?['-sample_fmt',item.id==='3'?'s32':'s16','-c:a','flac']:['-c:a','libmp3lame','-b:a','320k']),file);cp.execFileSync(ffmpeg,args);
        sources[item.id]=file;metadata[item.id]={codec:flac?'flac':'mp3',quality:flac?'lossless':'hq',requestedQuality:'lossless',losslessRequested:true,
            fallback:!flac,sampleRate:rate,bitsPerSample:flac?(item.id==='3'?24:16):undefined};
    }
    app=create(options(heard,async(method,args)=>{
        assert.strictEqual(method,'stream');calls.push(args.id);const bytes=fs.readFileSync(sources[args.id]),item=items.find(i=>i.id===args.id),source=metadata[args.id];
        if(args.id==='1'){
            const cut=Math.floor(bytes.length*.75);fs.writeFileSync(args.path,bytes.slice(0,cut));
            U.write(args.path+'.json',{bytes:cut,totalBytes:bytes.length,durationMs:item.durationMs,availableMs:2000,complete:false,source});
            await tail;fs.appendFileSync(args.path,bytes.slice(cut));finished=true;
        }else fs.writeFileSync(args.path,bytes);
        U.write(args.path+'.done',{bytes:bytes.length});U.write(args.path+'.json',{bytes:bytes.length,totalBytes:bytes.length,durationMs:item.durationMs,availableMs:item.durationMs,complete:true,source});
        return {bytes:bytes.length,durationMs:item.durationMs,source};
    }));
    await app.handle({cmd:'play',items,index:0});assert.strictEqual(app.player.state,'playing');assert(!finished,'FLAC begins before the download finishes');
    assert.strictEqual(app.player.source.codec,'flac');assert.strictEqual(app.player.source.bitsPerSample,16);releaseTail();
    await until(()=>app.player.state==='idle');assert.deepStrictEqual(calls.slice().sort(),['1','2','3']);assert.strictEqual(route.connects,1,'mixed codecs keep one continuous native audio route');
    const reference=cp.execFileSync('python3',['-c','import sys;sys.path.insert(0,"service");from pcm_codec import Decoder\nfor p in sys.argv[1:]:\n d=Decoder(p);d.start()\n while True:\n  b=d.read(4096)\n  if not b:break\n  sys.stdout.buffer.write(b)\n d.close()',...items.map(i=>sources[i.id])],{cwd:path.resolve(__dirname,'..'),maxBuffer:4*1048576});
    assert(fs.readFileSync(heard).equals(reference),'FLAC->MP3->24-bit FLAC emits every decoded PCM frame exactly once');
    assert(events.some(e=>e.ev==='player'&&e.item&&e.item.id==='2'&&e.source&&e.source.codec==='mp3'&&e.source.fallback));
    assert(app.warmCache.has('1','lossless'));await app.close();app=null;
    const cold=path.join(root,'cold.pcm');app=create(options(cold,async()=>{throw new Error('Cold cached replay must not request the network');}));
    await app.handle({cmd:'play',items:[items[0]],index:0});assert.strictEqual(app.player.source.codec,'flac');assert.strictEqual(app.player.state,'playing');
    await until(()=>app.player.state==='idle');assert(fs.statSync(cold).size>0);await app.close();app=null;
    console.log('PASS: real growing FLAC starts early, mixed FLAC/MP3/24-bit queue is sample-exact on one route, actual quality and cold cached replay');
})().catch(e=>{console.error(e.stack);console.error(logs.slice(-12).join('\n'));process.exitCode=1;}).then(async()=>{releaseTail();if(app)await app.close();U.remove(root);});
