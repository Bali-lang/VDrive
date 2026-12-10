'use strict';
// Real MP3 decoder, PCM process, queue and controller; AudioManager is an explicit host fake.
const fs=require('fs'),path=require('path'),os=require('os'),cp=require('child_process'),assert=require('assert');
const U=require('../service/util'),create=require('../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-pcm-app-')),sources=path.join(root,'sources');fs.mkdirSync(sources);
const ffmpeg=process.env.FFMPEG||'/tmp/vkvideo-dev/ffmpeg',events=[],calls=[],logs=[];
const pause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(test,limit){const end=Date.now()+(limit||8000);while(!test()){if(Date.now()>end)throw new Error('PCM integration timed out\n'+logs.slice(-10).join('\n'));await pause(10);}}
let releaseTail,completedFirst=false,failSecond=false,app;const tail=new Promise(resolve=>{releaseTail=resolve;});
const route={connId:null,connects:0,releases:0,init:async()=>{},owns:async()=>route.connId!==null,
    connect:async current=>{if(current() && route.connId===null){route.connId=9;route.connects++;}},release:async()=>{if(route.connId!==null)route.releases++;route.connId=null;}};
(async()=>{
    const items=[1,2,3].map(n=>({type:'track',id:String(n),title:'Трек '+n,artist:'Тест',durationMs:n===1?2000:1200,available:true}));
    for(const item of items)cp.execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','sine=frequency='+(400+Number(item.id)*100)+':sample_rate=48000:duration='+(item.durationMs/1000),'-ac','2','-c:a','libmp3lame','-b:a','320k',path.join(sources,item.id+'.mp3')]);
    U.mkdir(path.join(root,'state'),0o700);U.write(path.join(root,'state/account.json'),{uid:'1',access_token:'fixture',expires_at:Date.now()+3600000},0o600);
    const output=path.join(root,'heard.pcm');
    app=create({root:root,streaming:true,noSetuid:true,log:text=>logs.push(text),emit:event=>events.push(event),handoff:async()=>{},
        pcmOptions:{python:'python3',pcmSink:'file:'+output,pcmRoute:route},backend:async(method,args)=>{
            calls.push(method+':'+args.id);assert.strictEqual(method,'stream');if(failSecond && args.id==='2')throw U.error('Недоступен следующий трек.','NETWORK');
            const song=fs.readFileSync(path.join(sources,args.id+'.mp3')),duration=items.find(i=>i.id===args.id).durationMs;
            if(args.id==='1'){
                fs.writeFileSync(args.path,song.slice(0,65536),{mode:0o644});
                U.write(args.path+'.json',{bytes:65536,totalBytes:song.length,availableMs:1600,durationMs:duration,source:{codec:'mp3',quality:'nq'}},0o644);
                await tail;fs.appendFileSync(args.path,song.slice(65536));completedFirst=true;
            }else fs.writeFileSync(args.path,song,{mode:0o644});
            U.write(args.path+'.done',{bytes:song.length},0o644);
            U.write(args.path+'.json',{bytes:song.length,totalBytes:song.length,availableMs:duration,complete:true,durationMs:duration,source:{codec:'mp3',quality:'nq'}},0o644);
            return {bytes:song.length,durationMs:duration,source:{codec:'mp3',quality:'nq'}};
        }});
    await app.handle({cmd:'play',items:items,index:0});
    assert.strictEqual(app.player.state,'playing');assert(!completedFirst,'actual decoded playback begins before the MP3 download completes');
    assert(app.player.elapsed>0);assert.strictEqual(route.connects,1);releaseTail();
    await until(()=>app.player.item() && app.player.item().id==='2');assert.strictEqual(route.connects,1,'natural track transition never reconnects the car audio');
    await until(()=>app.player.state==='idle');
    assert.strictEqual(route.connects,1);assert.strictEqual(calls.length,3,'each MP3 is acquired once');
    const reference=cp.execFileSync('python3',['-c',
        'import sys;sys.path.insert(0,"service");from pcm_codec import Decoder\nfor p in sys.argv[1:]:\n d=Decoder(p);d.start()\n while True:\n  b=d.read(4096)\n  if not b:break\n  sys.stdout.buffer.write(b)\n d.close()',...items.map(i=>path.join(sources,i.id+'.mp3'))],{cwd:path.resolve(__dirname,'..'),maxBuffer:2*1024*1024});
    const heard=fs.readFileSync(output);assert(heard.equals(reference),'the application natural queue emits exactly all decoded samples, with no inserted gap or lost tail');
    assert.deepStrictEqual(events.filter(e=>e.ev==='player'&&e.state==='playing').map(e=>e.item.id).filter((v,n,a)=>n===0||v!==a[n-1]),['1','2','3']);
    // Exercise a genuine network failure after removing persistent copies.
    await app.handle({cmd:'clear_cache'});
    failSecond=true;await app.handle({cmd:'play',items:items.slice(0,2),index:0});await until(()=>app.player.state==='error');assert.strictEqual(app.player.error,'Недоступен следующий трек.','failed successor reports an error at EOF instead of buffering forever');
    await app.close();app=null;console.log('PASS: real application starts before full download, natural queue keeps one route and emits sample-exact continuous PCM for three tracks');
})().catch(error=>{console.error(error.stack);console.error(logs.slice(-20).join('\n'));process.exitCode=1;}).then(async()=>{releaseTail();if(app)await app.close();U.remove(root);});
