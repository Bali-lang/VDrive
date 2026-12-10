'use strict';
const fs=require('fs'),path=require('path'),os=require('os'),cp=require('child_process'),assert=require('assert');
const U=require('../service/util'),create=require('../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-pcm-controls-')),logs=[],wait=ms=>new Promise(r=>setTimeout(r,ms));
let app;
async function until(test){const end=Date.now()+6000;while(!test()){if(Date.now()>end)throw new Error('Timed out: '+logs.slice(-12).join('\n'));await wait(5);}}
const route={connId:null,init:async()=>{},connect:async()=>{route.connId=1;},owns:async()=>route.connId!==null,release:async()=>{route.connId=null;}};
(async()=>{
 const mp3=path.join(root,'tone.mp3'),pcm=path.join(root,'heard.pcm');
 cp.execFileSync(process.env.FFMPEG||'/tmp/vkvideo-dev/ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=777:sample_rate=44100:duration=4','-ac','2','-c:a','libmp3lame','-b:a','192k',mp3]);
 const song=fs.readFileSync(mp3),items=[1,2,3,4,5,6,7].map(n=>({type:'track',id:String(n),title:'Track '+n,durationMs:4000}));
 U.mkdir(path.join(root,'state'),0o700);U.write(path.join(root,'state/account.json'),{uid:'1',access_token:'fixture',expires_at:Date.now()+3600000},0o600);
 app=create({root:root,streaming:true,noSetuid:true,log:t=>logs.push(t),handoff:async()=>{},pcmOptions:{python:'python3',pcmSink:'file:'+pcm,pcmRoute:route},backend:async(method,args)=>{
   assert(['stream','download'].indexOf(method)>=0);fs.writeFileSync(args.path,song);U.write(args.path+'.done',{});U.write(args.path+'.json',{bytes:song.length,availableMs:4000,complete:true,durationMs:4000});return {bytes:song.length,durationMs:4000,source:{codec:'mp3',quality:'nq'}};
 }});
 await app.handle({cmd:'play',items:items,index:0});
 await wait(120);await app.handle({cmd:'toggle'});assert.strictEqual(app.player.state,'paused');
 const size=fs.statSync(pcm).size,token=app.player.audio.activeToken;
 assert.strictEqual(token,null);assert.strictEqual(app.player.audio.child,null);assert.strictEqual(route.connId,null,'manual pause releases ALSA and the AM route');
 await app.handle({cmd:'seek',ms:1500});await wait(150);
 assert.strictEqual(fs.statSync(pcm).size,size,'seeking on pause emits no audible PCM');assert.strictEqual(app.player.elapsed,1500);assert.strictEqual(app.player.audio.activeToken,token);
 await app.handle({cmd:'toggle'});assert.strictEqual(app.player.state,'playing');assert(app.player.elapsed>=1500,'resume decodes from the chosen position');
 await app.handle({cmd:'seek',ms:2500});assert(app.player.elapsed>=2500);
 await app.handle({cmd:'next',origin:'wheel',generation:app.player.gen});assert.strictEqual(app.player.item().id,'2');
 const one=app.handle({cmd:'next',origin:'wheel',generation:app.player.gen});
 await until(()=>app.player.item().id==='3');
 const two=app.handle({cmd:'next',origin:'wheel',generation:app.player.gen});await Promise.all([one,two]);
 assert.strictEqual(app.player.item().id,'4','arrows remain responsive while the preceding switch loads');assert.strictEqual(app.player.state,'playing');
 await app.handle({cmd:'previous',origin:'wheel',generation:app.player.gen});assert.strictEqual(app.player.item().id,'3');
 for(let i=0;i<9;i++){await app.handle({cmd:'repeat',mode:'all'});await app.handle({cmd:'next'});assert.strictEqual(app.player.state,'playing');}
 assert(app.player.audio.jobs.size<=6,'decoder jobs stay bounded after repeated switches');
 await app.handle({cmd:'repeat',mode:'one'});const id=app.player.item().id,gen=app.player.gen;
 await app.handle({cmd:'seek',ms:3000});await until(()=>app.player.gen>gen+1 && app.player.elapsed<1000);
 assert.strictEqual(app.player.item().id,id,'repeat-one uses a fresh decoder without changing queue selection');
 await app.handle({cmd:'stop'});await app.handle({cmd:'offline_add',items:[items[0]]});await until(()=>app.offline.snapshot().count===1);
 await app.close();app=null;
 const saved=U.read(path.join(root,'state/account.json'));saved.expires_at=0;saved.plus=false;U.write(path.join(root,'state/account.json'),saved);
 app=create({root:root,streaming:true,noSetuid:true,log:t=>logs.push(t),handoff:async()=>{},pcmOptions:{python:'python3',pcmSink:'file:'+path.join(root,'offline.pcm'),pcmRoute:route},backend:async method=>{throw new Error('Unexpected offline network call: '+method);}});
 await app.handle({cmd:'offline_configure',mode:'offline'});await app.handle({cmd:'quality',quality:'lossless'});
 await app.handle({cmd:'play',items:[items[0],items[1],items[0]],index:0});assert.strictEqual(app.player.state,'playing');assert.strictEqual(app.player.source.quality,'nq');
 await app.handle({cmd:'next'});assert.strictEqual(app.player.index,2,'streaming engine skips unavailable offline neighbours');assert.strictEqual(app.player.state,'playing');
 await app.close();app=null;console.log('PASS: actual PCM pause/seek/resume, panel/wheel controls, rapid skipping, repeat, bounded decoders, cold offline playback with expired credentials');
})().catch(e=>{console.error(e.stack);console.error(logs.slice(-20).join('\n'));process.exitCode=1;}).then(async()=>{if(app)await app.close();U.remove(root);});
