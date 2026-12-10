'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),vm=require('vm');
const Recorder=require('../kit/runtime/record').Recorder,View=require('../apps/maga_yamusic/view');
const track=i=>({type:'track',id:String(i),title:'Трек '+i,artist:'Исполнитель',durationMs:180000,available:true});
function harness(options){
    options=options||{};
    let implementation,event,frame,touch,focusEvent,back,cv,visibility,wheelEvent,knurlEvents,moving=false,now=Date.now();const commands=[],timers=new Map();
    const context={module:{exports:{}},exports:{},Buffer:Buffer,Date:{now:()=>now},Math:Math,Map:Map,Number:Number,console:console,setTimeout:(fn,ms)=>{const token={unref:()=>{}};timers.set(token,{fn:fn,at:now+ms});return token;},clearTimeout:token=>timers.delete(token)};
    context.require=name=>{
        if(name==='./kit/mgu')return {run:x=>{implementation=x;}};
        if(name==='./kit/record')return options.images||{setImage:()=>{}};
        if(name==='./kit/parked')return {watch:()=>({moving:()=>moving})};
        if(name==='./connection')return {Connection:class{constructor(log,fn){event=fn;}connect(){event({ev:'connected'});}send(msg){commands.push(msg);return true;}close(){}}};
        if(name==='./speller')return {spell:async()=> 'дорога'};
        if(name==='./view')return View;
        if(name==='./volume')return {watch:()=>({close:()=>{}})};
        if(name==='./memory')return require('../apps/maga_yamusic/memory');
        if(name==='./trace_watch')return require('../apps/maga_yamusic/trace_watch');
        if(name==='./widget')return options.widgetModule||{attach:()=>({update:()=>{},close:()=>{}})};
        if(name==='./wheel')return require('../apps/maga_yamusic/wheel');
        if(name==='./wheel_knurl')return require('../apps/maga_yamusic/wheel_knurl');
        if(name==='./track_sheet')return require('../apps/maga_yamusic/track_sheet');
        if(name==='./hud')return options.hud||{attach:()=>({turn:()=>{},update:()=>{},hide:()=>{},selection:()=>null,close:()=>{}})};
        if(name==='./wave_asset'){if(options.waveAsset)return require('../apps/maga_yamusic/wave_asset');throw new Error('Unit fixture uses the canvas fallback');}
        if(name==='zlib')return require('zlib');
        throw new Error('Unexpected UI dependency '+name);
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../apps/maga_yamusic/main.js'),'utf8'),context);
    const ctx={app:options.app||{},spec:options.spec,log:options.log||{warn:()=>{},info:()=>{}},display:{place:{scale:0.8,ox:0,oy:0},gpu:{native:true}},background:()=>{},hideButton:()=>{},focus:()=>{},
        widget:options.widget,
        signals:{loadConfig:()=>({}),watch:async(iface,instance,handlers)=>{assert(iface.indexOf('SteeringWheelPushButton')>=0);if(handlers.statusSearchSwitch1)wheelEvent=handlers.statusSearchSwitch1;if(handlers.statusRotarySteps)knurlEvents=handlers;return {shutdown:()=>{}};}},
        ui:{onClick:()=>{},onVisible:fn=>{visibility=fn;},image:(name,value)=>value},canvas:(w,h)=>{cv=new Recorder(w,h);cv.own=true;if(options.onCanvas)options.onCanvas(cv);const quad=cv.quad;cv.quad=function(points,color){assert.strictEqual(points.length,4,'real Recorder requires exactly four points');return quad.call(this,points,color);};return cv;},
        onPageFocus:fn=>{focusEvent=fn;},onTouch:fn=>{touch=fn;},onBack:fn=>{back=fn;},onLayout:()=>{},onSwipe:()=>{},loop:(name,hz,fn)=>{frame=fn;}};
    const controller=implementation.start(ctx);
    const api={state:controller.state,actions:controller.actions,commands:commands,emit:value=>{if(value.ev==='player' && !Number.isInteger(value.generation))value=Object.assign({generation:(Number(controller.state.player.generation)||1)+(controller.state.waveStarting?1:0)},value);event(value);},frame:()=>{frame();return cv;},rock:code=>wheelEvent({operationPushButtonAudioAutomaticTuningSteeringWheel:code}),knurl:()=>knurlEvents,advance:ms=>{now+=ms;Array.from(timers.entries()).forEach(pair=>{if(pair[1].at<=now){timers.delete(pair[0]);pair[1].fn();}});},visible:on=>visibility('VIEW',on),touch:(p,x,y)=>touch(p,x,y),focus:key=>focusEvent(key),back:edge=>back(edge),close:controller.close,moving:on=>{moving=on;},last:cmd=>commands.filter(x=>x.cmd===cmd).slice(-1)[0]};
    event({ev:'hello',account:{connected:true,name:'Тест',plus:true},auth:{state:'signed_in'},network:'direct',player:{state:'idle'}});api.frame();return api;
}
async function run(){
    const h=harness();
    h.actions.wave();assert.strictEqual(h.state.waveStarting,true);assert.strictEqual(h.state.mode,'player');
    h.emit({ev:'player',state:'idle',generation:1});h.frame();assert(!h.frame().targets.some(t=>t.key==='wave'),'first Wave request never renders a second start button during reset');
    h.emit({ev:'player',state:'loading',generation:1});h.actions.wave();assert.strictEqual(h.commands.filter(c=>c.cmd==='wave').length,1,'repeated taps cannot restart the pending Wave');
    h.emit({ev:'player',state:'loading',item:track(1),generation:2});assert(!h.state.waveStarting);
    h.emit({ev:'player',state:'playing',item:track(1),generation:2});
    h.actions.nav('liked');const request=h.last('browse');
    h.emit({ev:'browse',rid:'wrong',items:[track(999)],page:0,more:false});assert.strictEqual(h.state.items.length,0,'late unrelated browse cannot replace results');
    h.emit({ev:'browse',rid:request.rid,section:'liked',title:'Мне нравится',items:Array.from({length:30},(_,i)=>track(i+1)),page:0,more:true});
    h.frame();const countOnPage=View.listBox(h.state).count;h.focus('row:'+(countOnPage-1));h.actions.move(1);assert.strictEqual(h.state.offset,1);assert.strictEqual(h.state.focus,'row:'+countOnPage);
    h.focus('row:27');h.actions.move(1);assert.strictEqual(h.last('browse').page,1,'rotary scrolling automatically loads the next page');
    h.actions.nav('home');h.emit({ev:'browse',rid:h.last('browse').rid,items:[track(999)],page:1,more:false});assert.strictEqual(h.state.mode,'home');assert.strictEqual(h.state.items.length,0);
    await h.actions.search();assert.strictEqual(h.last('browse').q,'дорога');assert.strictEqual(h.state.mode,'search');
    const typed=h.last('browse');h.emit({ev:'browse',rid:typed.rid,items:[track(4)],page:0,more:false});h.actions.item(0);assert.strictEqual(h.last('play').index,0);
    h.emit({ev:'player',state:'playing',item:track(4),elapsed:12000,total:180000,index:0,count:3,shuffle:false,repeat:'off'});h.frame();
    h.rock(2);h.rock(2);h.rock(3);h.rock(0);assert.strictEqual(h.commands.filter(c=>c.cmd==='next').length,1,'real wheel rocker sends next once on release');h.rock(1);h.rock(0);assert.strictEqual(h.last('previous').cmd,'previous');
    const b=View.seekBox(),count=h.commands.filter(x=>x.cmd==='seek').length;
    h.touch(1,(b.x+b.w*0.2)*0.8,(b.y+20)*0.8);h.touch(2,(b.x+b.w*0.6)*0.8,(b.y+20)*0.8);
    assert.strictEqual(h.commands.filter(x=>x.cmd==='seek').length,count,'scrub preview does not flood seek commands');
    h.touch(3,(b.x+b.w*0.7)*0.8,(b.y+20)*0.8);assert.strictEqual(h.commands.filter(x=>x.cmd==='seek').length,count+1);assert(Math.abs(h.last('seek').ms-126000)<2);
    h.actions.shuffle();assert.strictEqual(h.last('shuffle').on,true);assert.strictEqual(h.state.player.shuffle,false,'shuffle changes only after service acknowledgement');
    h.state.player.item.artistId='77';h.actions.trackMenu(-1);h.frame();assert(h.state.menu);assert(h.frame().targets.every(t=>t.key.indexOf('menu:')===0),'modal removes underlying touch/iDrive targets');
    h.actions.menuAction('next');assert.strictEqual(h.last('queue_add').where,'next');assert.strictEqual(h.last('queue_add').items[0].id,'4');
    h.actions.trackMenu(-1);h.actions.menuAction('artistWave');assert.strictEqual(h.last('wave').seed,'artist:77');
    h.emit({ev:'player',state:'playing',item:track(4),elapsed:10,total:180000,index:0,count:2});h.frame();const phase=h.state.phase;h.advance(100);h.frame();assert(h.state.phase>phase);
    const audioCommands=()=>h.commands.filter(c=>['pause','stop','release_audio'].indexOf(c.cmd)>=0).length;
    const beforeMenu=audioCommands();
    h.visible(false);const hidden=h.state.phase;h.advance(1000);h.frame();
    assert.strictEqual(audioCommands(),beforeMenu,'BMW menu navigation must not pause or release background music');
    assert.strictEqual(h.state.player.state,'playing');
    assert.strictEqual(h.state.phase,hidden,'hidden screen never animates');const playingSkips=h.commands.filter(c=>c.cmd==='next').length;h.rock(2);h.rock(0);assert.strictEqual(h.commands.filter(c=>c.cmd==='next').length,playingSkips+1,'wheel works during our hidden playback');h.visible(true);
    assert.strictEqual(audioCommands(),beforeMenu,'returning from the BMW menu must not change playback');
    h.emit({ev:'player',state:'paused',item:track(4),elapsed:10,total:180000,index:0,count:2});const paused=h.state.phase;h.advance(1000);h.frame();assert.strictEqual(h.state.phase,paused,'paused screen never animates');
    h.visible(false);const pausedSkips=h.commands.filter(c=>c.cmd==='next').length;h.rock(2);h.rock(0);assert.strictEqual(h.commands.filter(c=>c.cmd==='next').length,pausedSkips,'hidden paused app cannot take radio steering buttons');h.visible(true);
    h.actions.quality('lossless');assert.strictEqual(h.last('quality').quality,'lossless');assert.strictEqual(h.state.quality,'nq');h.emit({ev:'quality',quality:'lossless'});assert.strictEqual(h.state.quality,'lossless');
    h.actions.profile();h.emit({ev:'account',connected:false});assert.strictEqual(h.state.items.length,0);assert.strictEqual(h.state.mode,'profile');
    h.emit({ev:'browse',rid:typed.rid,items:[track(88)],page:0,more:false});assert.strictEqual(h.state.items.length,0,'logout discards private responses');
    assert(View.officialUrl('https://ya.ru/device'));assert(!View.officialUrl('https://ya.ru.evil.example/device'));assert(!View.officialUrl('http://ya.ru/device'));
    h.state.account={connected:true};h.state.player.item.cover='fixture:player';h.actions.nav('liked');const coverRequest=h.last('browse');h.emit({ev:'browse',rid:coverRequest.rid,items:Array.from({length:5},(_,i)=>Object.assign(track(i+10),{cover:'fixture:'+i})),page:0,more:false});h.frame();
    assert.strictEqual(h.commands.filter(c=>c.cmd==='cover').length,4,'at most four cover requests');
    h.emit({ev:'cover',id:'fixture:0',w:240,h:240,rgba:Buffer.alloc(230400,100).toString('base64')});h.frame();assert(h.commands.some(c=>c.cmd==='cover'&&c.url==='fixture:3'),'fifth visible cover follows successful response');
    h.emit({ev:'cover_error',id:'fixture:1',code:'DNS'});h.frame();const failedCover=h.commands.filter(c=>c.cmd==='cover'&&c.url==='fixture:1').length;
    h.advance(5100);assert.strictEqual(h.commands.filter(c=>c.cmd==='cover'&&c.url==='fixture:1').length,failedCover+1,'reported image failures retry after backoff without waiting45seconds');
    const coverBefore=h.commands.filter(c=>c.cmd==='cover').length;h.frame();h.frame();assert.strictEqual(h.commands.filter(c=>c.cmd==='cover').length,coverBefore,'animation frames do not poll missing covers');
    h.advance(46000);h.advance(5100);assert(h.commands.filter(c=>c.cmd==='cover').length>coverBefore,'failed/expired cover retries on a low-rate timer');
    h.visible(false);const hiddenCovers=h.commands.filter(c=>c.cmd==='cover').length;h.advance(46000);assert.strictEqual(h.commands.filter(c=>c.cmd==='cover').length,hiddenCovers,'hidden inactive widget does not retry covers');h.visible(true);
    h.state.mode='player';h.state.player={state:'playing',item:Object.assign(track(4),{cover:'fixture:player'}),index:0};
    const rgba=Buffer.alloc(230400,121).toString('base64');h.emit({ev:'cover',id:'fixture:player',w:240,h:240,rgba:rgba});const pinned=h.state.covers['fixture:player'].pid;
    for(let i=0;i<130;i++)h.emit({ev:'cover',id:'ahead:'+i,w:240,h:240,rgba:Buffer.alloc(230400,i).toString('base64')});
    assert.strictEqual(h.state.covers['fixture:player'].pid,pinned,'a long prefetch session never evicts the current cover');assert(Object.keys(h.state.covers).length<=32,'picture memory stays bounded');
    const retry=harness();retry.state.player={state:'playing',item:Object.assign(track(3),{cover:'retry:current'})};retry.frame();
    for(let i=0;i<5;i++){const before=retry.commands.filter(c=>c.cmd==='cover'&&c.url==='retry:current').length;retry.emit({ev:'cover_error',id:'retry:current',code:'NETWORK'});retry.advance(50000);retry.frame();assert(retry.commands.filter(c=>c.cmd==='cover'&&c.url==='retry:current').length>before,'temporary errors never permanently disable current artwork');}retry.close();
    const states=[{mode:'home'}, {mode:'profile',auth:{state:'waiting',url:'https://ya.ru/device',code:'ABCD',expires_at:Date.now()+300000}}, {mode:'settings'}, {mode:'search',items:[track(3)]}, {mode:'container',items:[track(3)],title:'Альбом'}, {mode:'player',player:{state:'playing',item:track(4),elapsed:10,total:180000,index:0,count:2,repeat:'off'}}];
    states.forEach(change=>{Object.assign(h.state,{account:{connected:true},items:[],offset:0,error:'',loading:false,notice:''},change);if(change.mode==='profile')h.state.account={connected:false};const canvas=h.frame();canvas.targets.forEach(t=>assert(t.x>=h.state.viewport.touchLeft && t.y>=0 && t.x+t.w<=canvas.w && t.y+t.h<=canvas.h,'safe target '+t.key));});
    h.close();console.log('PASS: native UI navigation, rotary paging, late replies/logout, search, scaled touch scrubbing, server-confirmed controls, QR origins and target bounds');
}
if(require.main===module)run().catch(e=>{console.error(e.stack);process.exitCode=1;});
module.exports={harness:harness,track:track,run:run};
