'use strict';
const assert=require('assert'),Record=require('../kit/runtime/record'),Canvas=require('../kit/runtime/canvas').Canvas,View=require('../apps/maga_yamusic/view');
const first={id:'one',title:'Первый трек',artist:'Первый исполнитель',cover:'first'},second={id:'two',title:'Другой трек',artist:'Другой исполнитель',cover:'second'};
const covers={first:{pid:8801},second:{pid:8802}};
Record.setImage(8801,2,2,Buffer.from([20,180,60,255,20,180,60,255,20,180,60,255,20,180,60,255]));
Record.setImage(8802,2,2,Buffer.from([180,20,60,255,180,20,60,255,180,20,60,255,180,20,60,255]));
let opened=0,waves=0,profiles=0;
const actions={openPlayer:()=>opened++,wave:()=>waves++,profile:()=>profiles++};
['nav','previous','toggle','next'].forEach(k=>{actions[k]=()=>{};});
function frame(viewport,item,native,connected,state){
 const s={mode:'home',viewport:viewport,account:{connected:connected,name:'Профиль'},player:{item:item,state:state||'playing'},covers:covers,nativeImages:native,connected:true,phase:0};
 const cv=new Record.Recorder(viewport.w,viewport.h),texts=[],images=[];
 const text=cv.text;cv.text=function(value,x,y){texts.push({value:value,x:x,y:y});return text.apply(this,arguments);};
 ['picture','image'].forEach(kind=>{const draw=cv[kind];cv[kind]=function(pid,x,y,w,h){images.push({kind:kind,pid:pid,x:x,y:y,w:w,h:h});return draw.apply(this,arguments);};});
 View.draw(cv,s,actions);
 cv.targets.forEach(t=>assert(t.x>=viewport.touchLeft&&t.y>=0&&t.x+t.w<=viewport.w&&t.y+t.h<=viewport.h,'target remains usable: '+t.key));
 return {cv:cv,texts:texts,images:images};
}
for(const viewport of [{w:1600,h:600,touchLeft:70},{w:1600,h:520,touchLeft:70},{w:1280,h:480,touchLeft:70}]){
 for(const native of [false,true]){
  for(const item of [first,second]){
   const f=frame(viewport,item,native,true),hero=f.images.find(im=>im.pid===covers[item.cover].pid&&im.w>130&&im.y<viewport.h-100);
   assert(hero,'home shows a large current cover');assert.strictEqual(hero.pid,covers[item.cover].pid,'cover changes with current track');assert.strictEqual(hero.kind,native?'picture':'image');
   assert(f.texts.some(t=>t.value===item.title&&t.y<viewport.h-100),'current title is in hero, above the mini-player');
   assert(f.texts.some(t=>t.value===item.artist&&t.y<viewport.h-100),'current artist is in hero');
   assert(!f.cv.targets.some(t=>t.key==='home:player'),'current-track card does not duplicate its button in iDrive focus');
   f.cv.targets.find(t=>t.key==='wave').run();
   if(!native&&viewport.h===600&&item===first){const canvas=new Canvas(viewport.w,viewport.h);Record.play(f.cv.words(),canvas);const pos=(Math.floor(hero.y+hero.h/2)*viewport.w+Math.floor(hero.x+hero.w/2))*4;assert.deepStrictEqual(Array.from(canvas.d.slice(pos,pos+4)),[20,180,60,255],'software display paints actual cover pixels');}
  }
 }
 for(const connected of [false,true]){
  const f=frame(viewport,null,false,connected);
  assert.strictEqual(f.images.length,0,'empty home does not invent a track cover');assert(!f.cv.targets.some(t=>t.key==='home:player'),'no unusable player target without a track');assert(!f.texts.some(t=>t.value==='Сейчас играет'));
  f.cv.targets.find(t=>t.key==='wave').run();
 }
 const paused=frame(viewport,first,false,true,'paused');assert(paused.texts.some(t=>t.value==='На паузе'));
}
assert.strictEqual(opened,12,'the player button opens the current track');assert.strictEqual(waves,3);assert.strictEqual(profiles,3);
console.log('PASS: home follows current cover/title/artist on native and software displays; empty/paused states, iDrive targets and three viewport sizes');
