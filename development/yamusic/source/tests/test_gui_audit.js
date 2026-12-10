'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const assert=require('assert'),ui=require('./test_ui'),View=require('../apps/maga_yamusic/view');
const Record=require('../kit/runtime/record'),Display=require('../kit/runtime/display').Display;
const track=ui.track,rows=Array.from({length:20},(_,i)=>track(i+1));
function list(h,items){h.actions.nav('liked');h.emit({ev:'browse',rid:h.last('browse').rid,items,page:0,more:false});h.frame();}
function controller(h){
    const d=Object.create(Display.prototype);
    Object.assign(d,{place:{scale:.8,ox:0,oy:0},pageInput:()=>true,own:()=>true,buttons:()=>[],barH:()=>0,
        tabs:[],sheet:null,tickHandlers:[],onTouch:h.touch,log:{error(m,e){throw e||Error(m);}},_repaint(){}});
    return (phase,x,y)=>{d.pageTargets=h.frame().targets;d._touch(phase,x,y);};
}
function at(t){return [t.x+t.w/2,t.y+t.h/2];}

const h=ui.harness();
h.emit({ev:'player',state:'playing',item:track(1),total:180000});
h.actions.nav('liked');const request=h.last('browse');h.actions.openPlayer();
h.emit({ev:'browse',rid:request.rid,items:[track(2)]});assert.strictEqual(h.state.focus,'player:toggle');
h.actions.back();assert(h.state.loading && h.last('browse').rid!==request.rid);
h.actions.searchSaved('Музыка');h.actions.kind('album');const albums=h.last('browse');
h.actions.kind('track');assert.strictEqual(h.last('browse').kind,'track');assert(h.state.loading);
h.emit({ev:'error',cmd:'browse',rid:albums.rid,message:'Ошибка другого запроса'});assert(!h.state.notice);

h.emit({ev:'queue',items:rows,index:18,revision:1});h.actions.nav('queue');h.frame();
h.emit({ev:'queue',items:[track(1)],index:0,revision:2});
assert(h.frame().targets.some(t=>t.key==='row:0'));assert.strictEqual(h.state.offset,0);assert.strictEqual(h.state.focus,'row:0');

h.actions.openPlayer();h.frame();const b=View.seekBox(h.state),x=(b.x+b.w*.8)*.8,y=(b.y+15)*.8;
h.touch(1,x,y);h.emit({ev:'player',state:'playing',generation:50,item:track(2),total:170000});h.touch(3,x,y);
assert(!h.last('seek'),'release of an old track slider cannot seek its successor');
h.actions.scrubPress();assert.notStrictEqual(h.state.scrubMs,null);
h.emit({ev:'player',state:'playing',generation:51,item:track(2),total:160000});
assert.strictEqual(h.state.scrubMs,null);
assert.strictEqual(h.back(true),false,'BMW edge Back is preserved');

list(h,rows);const touch=controller(h);let t=h.frame().targets.find(t=>t.key==='row:1'),xy=at(t);
touch(1,xy[0],xy[1]);touch(3,xy[0],xy[1]);assert.strictEqual(h.commands.filter(m=>m.cmd==='play').length,1);
list(h,rows);t=h.frame().targets.find(t=>t.key==='row:1');xy=at(t);
touch(1,xy[0],xy[1]);h.advance(650);h.frame();touch(3,xy[0],xy[1]);assert(h.state.menu);
assert.strictEqual(h.commands.filter(m=>m.cmd==='play').length,1,'held row opens its actions without starting it');
h.actions.closeMenu();list(h,rows);touch(1,xy[0],xy[1]);touch(2,xy[0],xy[1]-95);touch(3,xy[0],xy[1]-95);
assert(h.state.offset>0);assert.strictEqual(h.commands.filter(m=>m.cmd==='play').length,1);
h.actions.nav('settings');h.state.account={connected:true,uid:'first'};h.actions.searchSaved('Приватный запрос');
h.emit({ev:'disconnected'});h.emit({ev:'connected'});h.emit({ev:'hello',account:{connected:true,uid:'second'},player:{state:'idle'}});
assert.strictEqual(h.state.query,'');assert.strictEqual(h.state.mode,'home');assert.strictEqual(h.actions.back(),false);
h.actions.wave();h.emit({ev:'error',cmd:'wave',message:'Нет сети'});
assert(!h.state.waveStarting && h.frame().targets.some(t=>t.key==='wave'),'failed first wave has a working retry');
h.emit({ev:'account',connected:false});h.actions.authCancel();assert.strictEqual(h.state.mode,'home');
h.actions.nav('collection');assert.strictEqual(h.state.mode,'profile');h.actions.authCancel();assert.strictEqual(h.state.mode,'home');
h.close();

const retry=ui.harness();
retry.actions.nav('liked');retry.emit({ev:'browse',rid:retry.last('browse').rid,items:rows,more:true,page:0});
retry.focus('row:18');retry.actions.move(1);const continuation=retry.last('browse');assert.strictEqual(continuation.page,1);
retry.emit({ev:'error',cmd:'browse',rid:continuation.rid,message:'Нет сети'});retry.actions.retry();
assert.strictEqual(retry.last('browse').page,1);assert.strictEqual(retry.state.items.length,20);
retry.close();

for(const vp of [{w:1280,h:480,touchLeft:70},{w:1600,h:600,touchLeft:70},{w:1600,h:520,touchLeft:70}]){
 for(const mode of ['player','offlineSettings','search'])for(const plus of [true,false]){
    const s={viewport:vp,mode,account:{connected:true,plus},connected:true,player:{item:rows[0],index:0,state:'playing'},queue:rows,
        searchHistory:['Первая','Вторая','Третья','Четвёртая','Пятая'],offset:0,offline:{},items:[]};
    const cv=new Record.Recorder(vp.w,vp.h);View.draw(cv,s,{});
    const k=Math.min(vp.w/1400,vp.h/560);
    const targets=cv.targets.filter(t=>/^player:(queue:|more|trackWave)|^offline:|^search:history:/.test(t.key));
    targets.forEach((a,i)=>{
        if(mode!=='player' && !plus)assert(a.y+a.h<=vp.h-132*k+.01,a.key+' covered by Plus banner');
        for(const b of targets.slice(i+1)){
            const ow=Math.min(a.x+a.w,b.x+b.w)-Math.max(a.x,b.x),oh=Math.min(a.y+a.h,b.y+b.h)-Math.max(a.y,b.y);
            assert(ow<.01 || oh<.01,a.key+' overlaps '+b.key);
        }
    });
 }
}
// Run the native sheet with the actual shipped kit module, which the installer locates next to the app.
const sheetModule={exports:{}},sheetPath=require.resolve('../apps/maga_yamusic/track_sheet');
require('vm').runInNewContext(require('fs').readFileSync(sheetPath,'utf8'),{
    module:sheetModule,require(name){
        if(name==='./kit/sheet')return require('../kit/runtime/sheet');
        if(name==='./design_view')return View;
        throw Error(name);
    }
});
let sheet,chosen;
const buttons=Array.from({length:8},(_,i)=>({key:String(i),label:'Действие '+i}));
sheetModule.exports.open({sheet:s=>{sheet=s;return true;}},{title:'Длинное название без пробелов '.repeat(40),kind:'track',buttons},
    key=>{chosen=key;},()=>{});
const menuCanvas=new Record.Recorder(1600,520);
const texts=[],write=menuCanvas.text.bind(menuCanvas);
menuCanvas.text=function(value,x,y,size,color,options){texts.push({value,x,y,width:menuCanvas.textWidth(value,size,options)});return write(value,x,y,size,color,options);};
const theme={bg:'#0a0c12',text:'#ffffff',dim:'#9c9eab',sel:'#2e8bef',accent:'#2e8bef'};
const first=sheet.draw(menuCanvas,theme);
assert(texts[0].x+texts[0].width<=menuCanvas.w-40,'long native menu title fits');
assert(!first.some(t=>t.i===7));
sheet.scroll(1200);const scrolled=sheet.draw(menuCanvas,theme);sheet.release();
scrolled.find(t=>t.i===7).act();assert.strictEqual(chosen,'7','last item reachable by touch alone');

const qr=new Record.Recorder(1600,520);
View.draw(qr,{mode:'profile',connected:true,account:{connected:false},auth:{state:'waiting',url:'https://ya.ru/device?q='+'a'.repeat(5000)}},{});
assert(qr.targets.some(t=>t.key==='auth:refresh'),'oversize verification URL leaves a recoverable login screen');
console.log('PASS GUI audit: controller row gestures, late browse/search, queue shrink, track switch, account boundaries, Wave retry and compact target geometry');
async function spellerLifecycle(){
    {
        const Display=require('../kit/runtime/display').Display,d=Object.create(Display.prototype);
        let visible=true,grabbed=true,claims=null;
        d.screen={name:'VIEW'};d.grabbing=true;d._lost=()=>{};
        d.ui={embedded:true,isVisible:n=>n==='VIEW',hasFocus:()=>true};
        d.gpu={embedded:true,grab:on=>{grabbed=on;},claim:rects=>{claims=rects;},show:on=>{visible=on;}};
        d.place={w:1280,h:480,scale:1};
        d.setNativeInput(true);d._syncVisible();d._grab();d._claimTabs([]);
        assert(!visible && !grabbed);assert.deepStrictEqual(claims,[]);
        d.setNativeInput(false);d._claimTabs([]);
        assert(visible && grabbed && claims.length===1,'controller and surface return after the BMW dialog closes');
    }

    let deadline,unsub=[],started=0;
    const mod={exports:{}};
    require('vm').runInNewContext(require('fs').readFileSync(require.resolve('../apps/maga_yamusic/speller'),'utf8'),
        {module:mod,setTimeout:fn=>{deadline=fn;return 1;},clearTimeout:()=>{}});
    const proxy={init:async()=>{},waitUntilAvailable:async()=>{},interactionState:{getValue:async()=>'READY'},
        start:async()=>{started++;},notify:{subscribe:async fn=>{fn({interactionParameters:new Map([[102,'трек'],[105,true]])});return 8;},unsubscribe:id=>{unsub.push(id);}}};
    const app={getUseCaseFactory:async()=>({create:async()=>({proxy})})};
    assert.strictEqual(await mod.exports.spell(app,'Поиск'),'трек');
    await new Promise(resolve=>setImmediate(resolve));assert.deepStrictEqual(unsub,[8]);assert.strictEqual(started,0);
    let release;proxy.waitUntilAvailable=()=>new Promise(r=>{release=r;});
    const request=mod.exports.spell(app,'Поиск').then(()=>false,()=>true);
    await new Promise(resolve=>setImmediate(resolve));deadline();assert(await request);
    release();await new Promise(resolve=>setImmediate(resolve));
    assert.deepStrictEqual(unsub,[8]);assert.strictEqual(started,0);
}
spellerLifecycle().then(()=>console.log('PASS speller bootstrap timeout and early-close subscription cleanup'),err=>{console.error(err);process.exitCode=1;});
