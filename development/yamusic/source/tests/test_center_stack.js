'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),Wheel=require('../apps/maga_yamusic/wheel');
const fixture=require('./fixtures/center_stack_20261124.json'),flush=()=>new Promise(resolve=>setImmediate(resolve));
function setup(){
 const handlers={},options={},commands=[],reports=[];let owner='track:1',closed=0;
 const center={fields:{[fixture.field]:{schema:fixture.schema,event:{id:32775}}}};
 const legacy={fields:{statusSearchSwitch1:{schema:{t:'Struct',e:[{n:Wheel.FIELD,t:'Enum',e:{KEINE_AKTION:0,SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS:1,SUCHLAUF_AUFWAERTS_MENUE_SKIP_RECHTS:2,SIGNAL_UNBEFUELLT:3}}]}}}};
 const ctx={signals:{loadConfig:iface=>iface===fixture.interface?center:legacy,
  watch:async(iface,instance,callbacks,log,opts)=>{assert.strictEqual(instance,'1');handlers[iface]=callbacks;options[iface]=opts;return {shutdown:()=>{closed++;}};}}};
 const watch=Wheel.watch(ctx,()=>owner,command=>commands.push(command),message=>reports.push(message));
 return {watch,commands,reports,options,owner:value=>{owner=value;},closed:()=>closed,
  center:(value,captured)=>handlers[fixture.interface][fixture.field]({[fixture.field]:value},captured),
  legacy:value=>handlers[Wheel.IFACE].statusSearchSwitch1({[Wheel.FIELD]:value})};
}
(async()=>{
 const t=setup();await flush();
 fixture.notifications.forEach(row=>t.center(row.value));
 assert.deepStrictEqual(t.commands,['next','previous','next','previous'],'both real PANEL/WHEEL sequences use CenterStack');
 assert(t.watch.status().includes('statusPushButtonSkip subscribed'));
 t.center('TASTE_SKIP_MINUS_RECHTS_BETAETIGT');t.center('TASTE_SKIP_MINUS_RECHTS_BETAETIGT');t.center('SIGNAL_UNGUELTIG');t.center('UNKNOWN_VALUE');
 assert.strictEqual(t.commands.length,4,'hold, invalid and unknown states cannot release');t.center('KEINE_AKTION');assert.strictEqual(t.commands.length,5);
 t.owner(false);t.center(1);t.owner('track:2');t.center(0);assert.strictEqual(t.commands.length,5,'no playing owner at press');
 t.center(2);t.owner('track:3');t.center(0);assert.strictEqual(t.commands.length,5,'generation changed while held');
 t.center(2);t.options[fixture.interface].availability(false);t.center(0);assert.strictEqual(t.commands.length,5,'provider loss discards the hold');
 t.watch.close();await flush();assert.strictEqual(t.closed(),2,'both subscriptions close');
 const d=setup();await flush();
 d.center(2);d.legacy(2);d.legacy(0);d.center(0);assert.deepStrictEqual(d.commands,['next'],'mirrored raw inputs dispatch once while UI generation is unchanged');
 d.center(2);d.center(0);assert.deepStrictEqual(d.commands,['next','next'],'a consumed duplicate does not swallow the next tap');
 d.center(1);d.legacy(1);d.center(0);d.legacy(0);assert.deepStrictEqual(d.commands,['next','next','previous'],'reverse delivery order also dispatches once');
 const arrival=d.options[fixture.interface].capture();d.owner('new-track:9');
 d.center(2,{value:arrival});d.center(0);assert.strictEqual(d.commands.length,3,'deferred press cannot be assigned to a new owner');
 d.owner(undefined);const empty=d.options[fixture.interface].capture();d.owner('new-track:10');
 d.center(2,{value:empty});d.center(0);assert.strictEqual(d.commands.length,3,'an undefined arrival owner is still captured');
 d.watch.close();
 const spec=JSON.parse(fs.readFileSync(path.join(__dirname,'../apps/maga_yamusic/app.json')));
 assert.strictEqual(spec.signals[fixture.interface][fixture.field],'s');assert(spec.signals[fixture.interface]._optional);
 console.log('PASS: real G30 CenterStack PANEL/WHEEL capture, one skip per release, invalid/hold filtering, owner/generation/provider guards and mirrored-input deduplication');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
