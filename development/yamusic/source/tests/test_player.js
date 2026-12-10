'use strict';
// Service integration fixtures. Actual MP3 decoding is exercised in test_mp3.py.
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const create=require('../service/daemon').create,U=require('../service/util');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-player-')),events=[],calls=[],ops=[],segments=new Map();
const track=id=>({type:'track',id:String(id),title:'Трек '+id,artist:'Тест',artistId:'77',durationMs:240000,available:true});
function deferred(){let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j;});return {promise,resolve,reject};}
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
async function until(fn){for(let n=0;n<1000;n++){if(fn())return;await sleep(2);}throw new Error('Player test timed out');}
U.mkdir(path.join(root,'state'),0o700);U.write(path.join(root,'state/account.json'),{access_token:'fixture_private_token',uid:'99',name:'Тест',plus:true,expires_at:Date.now()+1000000});
let app,segmentGate,downloadGate,releaseGate,preparing=false,clock=0,duration=240000,running=false,stale=false;
const audio={
 ownsConnection:async()=>running,
 init:async()=>ops.push('init'),dropLeftovers:async()=>ops.push('sweep'),
 pathKnown:true,currentPath:async()=>audio.path,
 play:async(file,current)=>{assert(current());assert(fs.existsSync(file));audio.path=file;clock=0;duration=segments.get(file)||240000;running=true;ops.push('play:'+path.basename(file));},
 replay:async(file,current)=>{assert(running || app.player.state==='loading');const before={path:audio.path,clock:{elapsed:clock,total:duration},state:await audio.currentState()};await audio.play(file,current);return before;},
 release:async()=>{running=false;ops.push('release');if(releaseGate)await releaseGate.promise;},
 seek:async()=>{throw new Error('MP3 seek must never use BMW setTime');},
 currentState:async()=>running?'PLAYER_STATE_PLAY':'PLAYER_STATE_STOP',
 currentTime:async()=>{if(stale)return {elapsed:56,total:240000};clock+=25;return {elapsed:clock,total:duration};}
};
app=create({root:root,noSetuid:true,audio:audio,emit:event=>events.push(event),log:()=>{},
 audioOptions:{audioStartWaitMs:60,audioSeekPollMs:5},handoff:async()=>ops.push('handoff'),
 cancel:owner=>{if(/^player-file-/.test(owner) && downloadGate)downloadGate.reject(U.error('cancelled','CANCELLED'));},
 backend:async(method,args)=>{
  calls.push({method:method,args:args});
  if(method==='download'){if(downloadGate)await downloadGate.promise;fs.writeFileSync(args.path,'ID3 fixture');return {bytes:11,durationMs:240000,source:{codec:'mp3',quality:args.quality,requestedQuality:args.quality,bitrateKbps:192}};}
  if(method==='segment'){preparing=true;if(segmentGate)await segmentGate.promise;const offset=Math.max(0,Math.floor(args.ms/25)*25-25);fs.writeFileSync(args.path,'fragment fixture');segments.set(args.path,240000-offset);return {offsetMs:offset,targetMs:args.ms,audibleMs:offset+25,prerollMs:25,frameMs:25,durationMs:240000-offset,totalMs:240000,primerFrames:1};}
  if(method==='browse')return {section:args.section,page:args.page,more:false,items:[track(3)],title:'Плейлист'};
  if(method==='wave')return args.session?{session:'radio-1',batch:'batch-2',items:[Object.assign(track(6),{available:false}),track(9)]}:{session:'radio-1',batch:'batch-1',items:[Object.assign(track(30),{available:false}),track(4),track(5)]};
  if(method==='feedback')return true;
  if(method==='like'||method==='dislike')return {id:String(args.id),on:args.on};
  throw new Error('Unexpected fixture method '+method);
 }});
(async()=>{
 await app.handle({cmd:'hello'});assert.strictEqual(ops.length,0,'idle start cannot take audio');
 assert(!JSON.stringify(app.hello()).includes('fixture_private_token'));
 await app.handle({cmd:'play',items:[track(1),track(2)],index:0});assert.strictEqual(app.player.state,'playing');assert(running);assert(ops.indexOf('handoff')<ops.findIndex(x=>x.indexOf('play:')===0));
 await app.handle({cmd:'seek',ms:197945});assert.strictEqual(app.player.state,'playing');assert(app.player.elapsed>=197945&&app.player.elapsed<198100);assert(clock<1000,'native clock starts at zero in the fragment');assert(app.player.media.offsetMs>197000);
 // A stale original 56 ms clock has the wrong total for the fragment and never confirms.
 stale=true;await app.handle({cmd:'seek',ms:197945});assert.strictEqual(app.player.state,'error');assert(app.player.error.includes('не подтвердил'));assert(!running);stale=false;
 await app.handle({cmd:'resume'});assert.strictEqual(app.player.state,'playing');
 segmentGate=deferred();preparing=false;const changing=app.handle({cmd:'seek',ms:20000});await until(()=>preparing);
 const before=ops.filter(x=>x.indexOf('play:')===0).length;
 const latest=app.handle({cmd:'seek',ms:90000});segmentGate.resolve();segmentGate=null;await changing;await latest;
 assert.strictEqual(ops.filter(x=>x.indexOf('play:')===0).length,before+1,'cancelled fragment cannot open a source');assert(app.player.elapsed>=90000 && app.player.elapsed<90200);
 await app.handle({cmd:'pause'});const pausedOps=ops.length;await app.handle({cmd:'seek',ms:9000});assert.strictEqual(ops.length,pausedOps);assert.strictEqual(app.player.elapsed,9000);
 releaseGate=deferred();const resuming=app.handle({cmd:'resume'});await sleep(2);const pausing=app.handle({cmd:'pause'});releaseGate.resolve();releaseGate=null;await resuming;await pausing;assert(!running);assert.strictEqual(app.player.state,'paused');
 await app.handle({cmd:'resume'});assert(app.player.elapsed>=9000 && app.player.elapsed<9200);
 // Old full-file notifications cannot overwrite the logical offset after seek.
 const elapsed=app.player.elapsed;app.player.onTime({elapsed:56,total:240000});assert.strictEqual(app.player.elapsed,elapsed);
 running=false;await app.player.onState('PLAYER_STATE_STOP');assert.strictEqual(app.player.state,'paused');assert(!ops.slice(-1)[0].includes('STOP'),'external STOP cannot stop a newly selected source');
 await app.handle({cmd:'queue_add',items:[track(7)],where:'next'});assert.strictEqual(app.player.items[1].id,'7');await app.handle({cmd:'queue_add',items:[track(8)],where:'end'});assert.strictEqual(app.player.items.slice(-1)[0].id,'8');
 await app.handle({cmd:'quality',quality:'lossless'});assert.strictEqual(app.settings.quality,'lossless');assert.strictEqual(JSON.parse(fs.readFileSync(path.join(root,'conf/config.json'))).quality,'lossless');
 const oldDownloads=calls.filter(c=>c.method==='download'&&c.args.id==='1').length;
 await app.handle({cmd:'seek',ms:14000});await app.handle({cmd:'resume'});assert.strictEqual(app.player.source.quality,'nq','seek/resume keep current track quality after changing the next-track setting');assert.strictEqual(calls.filter(c=>c.method==='download'&&c.args.id==='1').length,oldDownloads,'seek alone must not redownload a new quality');
 await app.handle({cmd:'queue_play',index:1});assert(calls.some(c=>c.method==='download'&&c.args.id==='7'&&c.args.quality==='lossless'));assert.strictEqual(app.player.source.codec,'mp3');
 await app.handle({cmd:'stop'});assert.strictEqual(fs.readdirSync(path.join(root,'cache')).length,0);assert(fs.existsSync(path.join(root,'state/account.json')));
 await app.handle({cmd:'play',items:[track(1)],index:0,context:{section:'playlist',id:'99:3',page:0,more:true}});
 const media=app.player.media;app.player.nativeClock={elapsed:239000,at:Date.now()};app.player.onTime({elapsed:239500,total:240000});running=false;await app.player.onState('PLAYER_STATE_STOP');
 await until(()=>app.player.state==='playing'&&app.player.item().id==='3');assert(calls.some(c=>c.method==='browse'&&c.args.page===1));
 await app.handle({cmd:'wave',seed:'track:3'});assert(calls.some(c=>c.method==='wave'&&c.args.seed==='track:3'));assert.strictEqual(app.player.item().id,'4');
 await app.handle({cmd:'seek',ms:50000});app.player.feedback('skip');await until(()=>calls.some(c=>c.method==='feedback'&&c.args.positionMs>=50000));assert(calls.filter(c=>c.method==='feedback'&&c.args.positionMs>=50000).every(c=>c.args.elapsed<1000),'seek position cannot count as listening time');
 await app.handle({cmd:'like',id:'4',on:true});assert(app.player.item().liked);await app.handle({cmd:'dislike',id:'4',on:true});assert.strictEqual(app.player.item().id,'5');assert.strictEqual(app.player.items[0].liked,false);
 const handoffs=ops.filter(x=>x==='handoff').length;
 await app.handle({cmd:'next'});assert.strictEqual(app.player.item().id,'9');assert(calls.some(c=>c.method==='wave' && c.args.session==='radio-1' && c.args.queue.join(',')==='4,5'));
 await app.handle({cmd:'previous'});assert.strictEqual(app.player.item().id,'5');assert.strictEqual(ops.filter(x=>x==='handoff').length,handoffs);
 assert.strictEqual(calls.filter(c=>c.method==='feedback' && c.args.event==='trackStarted').slice(-1)[0].args.batch,'batch-1');
 await app.handle({cmd:'repeat',mode:'one'});assert.strictEqual(app.player.nextIndex(false),app.player.index);
 await app.handle({cmd:'play',items:[track(10),track(11),track(12)],index:0});const buttonsGeneration=app.player.gen;
 await Promise.all([app.player.wheel('next',buttonsGeneration,'native'),app.handle({cmd:'next',origin:'wheel',generation:buttonsGeneration})]);
 assert.strictEqual(app.player.item().id,'11','native forwarding and raw wheel must not skip two tracks for one press');
 await app.handle({cmd:'stop'});downloadGate=deferred();const loading=app.handle({cmd:'play',items:[track(6)],index:0});await until(()=>calls.some(c=>c.method==='download'&&c.args.id==='6'));
 await app.handle({cmd:'stop'});await loading;downloadGate=null;assert.strictEqual(app.player.state,'idle');assert.strictEqual(fs.readdirSync(path.join(root,'cache')).length,0);
 assert.strictEqual(fs.statSync(path.join(root,'state/account.json')).mode&0o777,0o600);
 await app.close();console.log('PASS: fragment clocks, rejected stale 56ms, latest seek, pause/resume cancellation, logical Wave feedback, queue insertion/pagination, quality persistence, track radio/dislike, private credentials/cache');
})().catch(async error=>{console.error(error.stack);process.exitCode=1;await app.close();}).then(()=>U.remove(root));
