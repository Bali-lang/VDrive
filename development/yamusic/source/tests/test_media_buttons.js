'use strict';
const assert=require('assert'),MediaButtons=require('../service/media_buttons').MediaButtons;
const values={PLAY:0,PAUSE:1,STOP:2,ITEM_NEXT:3,ITEM_PREV:4,SCAN_NEXT:5};
function description(nested){
 const fields=[{n:'button',t:'Enum',e:values},{n:'action',t:'Enum',e:{PRESS:0,RELEASE:1}}];
 return {fields:{configureButtonEventForwarding:{getter:{id:520},setter:{id:536},schema:{t:'ArrayD',e:{t:'Enum',e:values}}}},
 events:{buttonEventForward:{schema:{t:'Struct',e:nested?[{n:'event',t:'Struct',e:fields}]:fields}}}};
}
(async()=>{
 for(const nested of [false,true]){
  let current=true,config=['SCAN_NEXT'],handler;const writes=[],commands=[];
  const proxy={subscribe:async s=>{handler=s.onReceive;},getValue:async()=>config.slice(),setValue:async(name,value)=>{assert.strictEqual(name,'configureButtonEventForwarding');writes.push(value.slice());config=value.slice();}};
  const buttons=new MediaButtons(proxy,description(nested),cmd=>commands.push(cmd),()=>{});
  await buttons.attach();assert.strictEqual(writes.length,0,'idle subscription does not change source configuration');
  const input=(button,action)=>handler(nested?{event:{button:button,action:action}}:{button:button,action:action});
  input('ITEM_NEXT','PRESS');assert.strictEqual(commands.length,0);
  await buttons.enable(()=>current);assert.deepStrictEqual(config,['ITEM_NEXT','ITEM_PREV']);assert(!config.includes('STOP'));
  input('ITEM_NEXT','PRESS');input('ITEM_NEXT','PRESS');input('ITEM_NEXT','RELEASE');input(4,0);input(4,1);
  assert.deepStrictEqual(commands,['next','previous'],'string and descriptor-derived numeric events');
  current=false;input('ITEM_NEXT','PRESS');assert.strictEqual(commands.length,2,'cancelled owner cannot dispatch');
  input('ITEM_PREV','RELEASE');assert.strictEqual(buttons.held,null,'release clears a hold even after playback generation changed');
  await buttons.restore(()=>true);assert.deepStrictEqual(config,['SCAN_NEXT'],'prior native configuration restored');
  current=true;await buttons.enable(()=>current);config=['PLAY'];await buttons.restore(()=>true);assert.deepStrictEqual(config,['PLAY'],'foreign replacement configuration remains');
  await buttons.enable(()=>current);input('ITEM_NEXT','PRESS');const repeatedTrack=commands.length;await buttons.restore(()=>true);await buttons.enable(()=>current);input('ITEM_NEXT','PRESS');assert.strictEqual(commands.length,repeatedTrack+1,'a release lost between source generations must not block the next track');
  await buttons.enable(()=>current);const before=writes.length;await buttons.restore(()=>false);assert.strictEqual(writes.length,before,'lost route cannot restore shared configuration');
 }
 let resolveRead,current=true;const writes=[];
 const delayed=new MediaButtons({subscribe:async()=>{},getValue:()=>new Promise(r=>{resolveRead=r;}),setValue:async(n,v)=>writes.push(v)},description(false),()=>{},()=>{});
 await delayed.attach();const pending=delayed.enable(()=>current);current=false;resolveRead([]);await pending;assert.strictEqual(writes.length,0,'cancellation during initial getter');
 // A firmware may return a button set in a different order. It must remain
 // owned across tracks and still restore the old set when playback ends.
 let reordered=['SCAN_NEXT'];const sortedCommands=[];
 const sorted=new MediaButtons({subscribe:async()=>{},getValue:async()=>reordered.slice().reverse(),setValue:async(n,v)=>{reordered=v.slice();}},description(false),cmd=>sortedCommands.push(cmd),()=>{});
 await sorted.attach();await sorted.enable(()=>true);assert(sorted.active.enabled);
 await sorted.enable(()=>true);assert(!sorted.displaced,'reordered readback is not a foreign owner');
 sorted.receive({button:'ITEM_NEXT',action:'PRESS'});assert.deepStrictEqual(sortedCommands,['next']);
 await sorted.restore(()=>true);assert.deepStrictEqual(reordered,['SCAN_NEXT']);
 // A resolved setter is not proof that firmware applied the configuration.
 const diagnostic=[],blockedCommands=[];let rawInput;
 const ignoredWrite=new MediaButtons({subscribe:async s=>{rawInput=s.onReceive;},getValue:async()=>[],setValue:async()=>[]},description(false),cmd=>blockedCommands.push(cmd),message=>diagnostic.push(message));
 await ignoredWrite.attach();await ignoredWrite.enable(()=>true);
 rawInput({button:'ITEM_NEXT',action:'PRESS'});rawInput({button:'ITEM_NEXT',action:'UNEXPECTED_ACTION'});rawInput({button:'ITEM_NEXT',action:'RELEASE'});
 assert(!ignoredWrite.active.enabled);assert.deepStrictEqual(blockedCommands,[],'ignored write cannot enable physical controls');
 assert(diagnostic.some(s=>s.includes('forwarding readback mismatch')));
 assert(diagnostic.some(s=>s.includes('action=UNEXPECTED_ACTION')),'events are visible before action filtering');
 assert.strictEqual(ignoredWrite.received,3);
 for(let n=0;n<50;n++)rawInput({button:'ITEM_NEXT',action:'RELEASE'});
 assert.strictEqual(diagnostic.filter(s=>/^media buttons: event /.test(s)).length,40,'raw diagnostics are bounded');
 let active=true,applied=[],reads=0;const cancelledCommands=[];
 const cancelled=new MediaButtons({subscribe:async()=>{},getValue:async()=>{if(++reads===2)active=false;return applied.slice();},setValue:async(n,v)=>{applied=v.slice();}},description(false),cmd=>cancelledCommands.push(cmd),()=>{});
 await cancelled.attach();await cancelled.enable(()=>active);cancelled.receive({button:'ITEM_NEXT',action:'PRESS'});
 assert.deepStrictEqual(cancelledCommands,[],'cancellation during readback cannot dispatch a button');
 await cancelled.restore(()=>true);assert.deepStrictEqual(applied,[],'cancelled applied configuration can still be restored by its owner');
 let readOnlyInput,readOnlyOwned=false;const observed=[];
 const readOnly=description(false);delete readOnly.fields.configureButtonEventForwarding.setter;
 const observer=new MediaButtons({subscribe:async s=>{readOnlyInput=s.onReceive;},getValue:()=>{throw new Error('no getter needed for passive observation');}},readOnly,cmd=>observed.push(cmd),()=>{});
 await observer.attach();await observer.observe(()=>true,async()=>readOnlyOwned);readOnlyInput({button:'ITEM_NEXT',action:'PRESS'});assert.strictEqual(observed.length,0);
 readOnlyOwned=true;await observer.observe(()=>true,async()=>readOnlyOwned);readOnlyInput({button:'ITEM_NEXT',action:'PRESS'});readOnlyInput({button:'ITEM_NEXT',action:'RELEASE'});assert.deepStrictEqual(observed,['next']);await observer.restore(()=>true);
 const missing=new MediaButtons({setValue:()=>{throw new Error('must not set unsupported field');}}, {},()=>{},()=>{});await missing.attach();await missing.enable(()=>true);assert(!missing.supported);
 console.log('PASS: native panel forwarding, verified/reordered readback, bounded raw diagnostics, schema events, cancellation and restore ownership');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
