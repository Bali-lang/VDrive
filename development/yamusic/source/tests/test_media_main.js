'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),vm=require('vm');
const HUD=require('../apps/maga_yamusic/hud'),Knurl=require('../apps/maga_yamusic/wheel_knurl');
const H=require('./test_hud'),View=require('../apps/maga_yamusic/view');
async function run(){
    let definition,receive,hud,visibility;const commands=[],callbacks={},availability={},capture={},c=H.client(),time=H.clock();
    const originalTheme=()=>({kept:17}),display={theme:originalTheme};
    const deps={
        './kit/mgu':{run:value=>{definition=value;}},
        './kit/record':{setImage:()=>{}},'./kit/parked':{watch:()=>({moving:()=>false})},
        './view':View,'./connection':{Connection:class{
            constructor(log,fn){receive=fn;}send(value){commands.push(value);return true;}connect(){receive({ev:'connected'});}close(){}
        }},
        './speller':{spell:async()=>''},'./volume':{watch:()=>({close:()=>{}})},
        './memory':require('../apps/maga_yamusic/memory'),
        './trace_watch':require('../apps/maga_yamusic/trace_watch'),
        './widget':{attach:()=>({update:()=>{},close:()=>{}})},
        './wheel':{watch:()=>({close:()=>{},status:()=>'',reset:()=>{}})},'./wheel_knurl':Knurl,
        './track_sheet':{},'./hud':{attach:(state,options)=>{
            hud=HUD.attach(state,Object.assign({},options,{client:c.cr,setTimeout:time.later,clearTimeout:time.cancel}));return hud;
        }}
    };
    vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../apps/maga_yamusic/main.js'),'utf8'),{
        require:name=>{if(Object.prototype.hasOwnProperty.call(deps,name))return deps[name];throw new Error('test fallback '+name);},
        module:{exports:{}},Buffer:Buffer,Map:Map,Set:Set,Date:Date,Math:Math,Number:Number,console:console,
        setTimeout:time.later,clearTimeout:time.cancel
    });
    const controller=definition.start({display:display,log:{},ui:{onClick:()=>{},onVisible:fn=>{visibility=fn;}},loop:()=>{},background:()=>{},
        signals:{watch:async(iface,instance,handlers,log,o)=>{
            const name=Object.keys(handlers)[0];callbacks[name]=handlers[name];availability[name]=o.availability;capture[name]=o.capture;o.availability(true);
            return {available:true,shutdown:()=>{}};
        }}});
    await new Promise(resolve=>setImmediate(resolve));
    const s=H.state();receive({ev:'hello',hudWheelGate:true,account:{connected:false},player:s.player});
    receive({ev:'queue',revision:s.queueRevision,items:s.queue,index:1});
    assert(commands.some(cmd=>cmd.cmd==='hud_renderer' && cmd.available===true));
    function silentHud(){assert.strictEqual(hud.status().view,'');assert.strictEqual(hud.status().open,false);assert.strictEqual(c.text().length,0,'playback updates must not publish visible HUD text');}
    silentHud();receive({ev:'time',elapsed:1000,total:180000});silentHud();
    const audioBeforeMenu=commands.filter(cmd=>['pause','stop','release_audio'].indexOf(cmd.cmd)>=0).length;
    visibility('VIEW',false);
    assert.strictEqual(commands.filter(cmd=>['pause','stop','release_audio'].indexOf(cmd.cmd)>=0).length,audioBeforeMenu,'background music survives BMW menu navigation');
    receive(Object.assign({ev:'player'},s.player,{state:'paused'}));silentHud();
    receive(Object.assign({ev:'player'},s.player,{state:'loading'}));silentHud();
    receive(Object.assign({ev:'player'},s.player,{generation:8,item:Object.assign({},s.player.item,{id:'3',title:'Другое название'})}));silentHud();
    receive(Object.assign({ev:'player'},s.player));silentHud();
    assert.strictEqual(display.theme().kept,17);assert.strictEqual(display.theme().accent,View.C.yellow);
    const owner=()=>({value:capture.statusRotarySteps()});
    const step=()=>callbacks.statusRotarySteps(128,owner());
    const press=()=>{callbacks.statusRotaryPress(1,owner());callbacks.statusRotaryPress(0,owner());};
    press();silentHud();callbacks.statusRotarySteps(127,owner());silentHud();
    step();assert.strictEqual(hud.status().index,2,'main applies preview before any asynchronous ownership reply');
    press();assert(!commands.some(cmd=>cmd.cmd==='hud_select'));c.shown();
    let selects=commands.filter(cmd=>cmd.cmd==='hud_select');assert.strictEqual(selects.length,1);assert.strictEqual(selects[0].id,'3');
    silentHud();receive({ev:'time',elapsed:2000,total:180000});silentHud();
    assert(!commands.some(cmd=>cmd.cmd==='hud_turn'),'no daemon echo can replay local preview');
    // A held or queued press from before a stock interruption cannot select
    // the restored list, even if the song/queue generation did not change.
    step();c.cr._event({ev:'target',target:'hud',state:'acquiring',holder:''});
    assert.strictEqual(commands.filter(cmd=>cmd.cmd==='hud_renderer').slice(-1)[0].available,true,'normal acquiring preserves the wheel filter');
    step();assert.strictEqual(hud.status().index,3);time.advance(32);c.shown();
    const staleDown=owner();callbacks.statusRotaryPress(1,staleDown);
    c.cr._event({ev:'target',target:'hud',state:'waiting',holder:'stock'});
    assert(hud.status().open);assert.strictEqual(commands.filter(cmd=>cmd.cmd==='hud_renderer').slice(-1)[0].available,false);
    c.cr._event({ev:'target',target:'hud',state:'loaded',holder:''});c.shown();
    callbacks.statusRotaryPress(0,owner());assert.strictEqual(commands.filter(cmd=>cmd.cmd==='hud_select').length,1,'held pre-yield click is discarded');
    callbacks.statusRotaryPress(1,staleDown);callbacks.statusRotaryPress(0,owner());
    assert.strictEqual(commands.filter(cmd=>cmd.cmd==='hud_select').length,1,'late pre-yield down cannot arm a post-yield click');
    press();assert.strictEqual(commands.filter(cmd=>cmd.cmd==='hud_select').length,2,'a fresh click selects the restored preview');silentHud();
    step();c.shown();callbacks.statusRotaryPress(1,owner());
    c.cr._event({ev:'target',target:'hud',state:'waiting',holder:'stock'});
    c.cr._event({ev:'target',target:'hud',state:'loaded',holder:''});c.shown();
    press();assert.strictEqual(commands.filter(cmd=>cmd.cmd==='hud_select').length,3,'a fresh complete click works even if the old release never arrived');silentHud();
    step();receive({ev:'hud',delta:1,generation:7,revision:4});assert.strictEqual(hud.status().index,2,'late legacy echoes are ignored');
    press();receive({ev:'queue',items:s.queue,revision:5,index:1});c.shown();assert.strictEqual(commands.filter(cmd=>cmd.cmd==='hud_select').length,3);
    step();press();availability.statusRotaryPress(false);c.shown();
    assert.strictEqual(commands.filter(cmd=>cmd.cmd==='hud_select').length,3);
    assert.strictEqual(commands.filter(cmd=>cmd.cmd==='hud_renderer').slice(-1)[0].available,false,'subscription loss withdraws daemon renderer eligibility');
    availability.statusRotaryPress(true);step();press();receive({ev:'hud_gate',available:false});c.shown();
    assert.strictEqual(commands.filter(cmd=>cmd.cmd==='hud_select').length,3);
    receive({ev:'disconnected'});assert.strictEqual(hud.status().view,'');controller.close();assert.strictEqual(display.theme,originalTheme);
    console.log('PASS: BMW menu preserves music and background HUD wheel control; playback stays silent on HUD, wheel-only list, fast turn/press, delayed echoes, revisions and subscription/gate loss');
}
module.exports={run:run};
if(require.main===module)run().catch(e=>{console.error(e.stack);process.exitCode=1;});
