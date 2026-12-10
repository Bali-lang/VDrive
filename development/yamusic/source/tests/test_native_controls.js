'use strict';
// Production NativePlayer/NativeAudio, native queue, raw BMW schemas and daemon.
// HMI is never opened; SOME/IP transport and media bytes are host fixtures.
const assert=require('assert'),U=require('../service/util');
const fixture=require('./test_native_player'),Inputs=require('../service/wheel_inputs');
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(test,message){const end=Date.now()+3500;while(!test()){if(Date.now()>end)throw new Error(message);await delay(5);}}
const tracks=[1,2,3,4].map(id=>({type:'track',id:String(id),title:'Track '+id,durationMs:id===2?130000:120000}));
function descriptor(name,field,member,values){
    return {name,serviceId:0xA000,instances:{1:1},fields:{[field]:{event:{id:32769,groups:[1]},schema:{t:'Struct',e:[{n:member,t:'Enum',e:values}]}}}};
}
function configure(mode){return ({descs,options})=>{
    const raw=mode!=='forward-ro',mp=descs.MediaPlayer;
    options.controlDescriptions=raw?{
        [Inputs.IFACE]:descriptor(Inputs.IFACE,'statusSearchSwitch1',Inputs.FIELD,{KEINE_AKTION:0,SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS:17,SUCHLAUF_AUFWAERTS_MENUE_SKIP_RECHTS:19,SIGNAL_UNBEFUELLT:255}),
        [Inputs.CENTER_IFACE]:descriptor(Inputs.CENTER_IFACE,Inputs.CENTER_FIELD,Inputs.CENTER_FIELD,{KEINE_AKTION:0,TASTE_SKIP_MINUS_LINKS_BETAETIGT:11,TASTE_SKIP_MINUS_RECHTS_BETAETIGT:13,SIGNAL_UNGUELTIG:255})
    }:{};
    if(mode!=='raw'){
        const values={PLAY:0,PAUSE:1,STOP:2,ITEM_NEXT:3,ITEM_PREV:4};
        mp.events.buttonEventForward={schema:{t:'Struct',e:[{n:'button',t:'Enum',e:values},{n:'action',t:'Enum',e:{PRESS:0,RELEASE:1}}]}};
        mp.fields.configureButtonEventForwarding={getter:{id:520},schema:{t:'ArrayD',e:{t:'Enum',e:values}}};
        if(mode==='forward-rw')mp.fields.configureButtonEventForwarding.setter={id:536};
    }
};}
async function run(mode){
    U.remove(fixture.root);
    const f=await fixture.harness({configureFixture:configure(mode)}),app=f.service;
    try{
        await app.handle({cmd:'play',items:tracks,index:0});
        assert.strictEqual(app.player.state,'playing');
        const playing=index=>app.player.index===index&&app.player.state==='playing';
        if(mode==='forward-ro'){
            await until(()=>app.player.audio.mediaButtons.active&&app.player.audio.mediaButtons.active.observedOnly,'read-only MediaPlayer events were never armed');
            f.s.feed('buttonEventForward',{button:'ITEM_NEXT',action:'PRESS'});f.s.feed('buttonEventForward',{button:'ITEM_NEXT',action:'RELEASE'});
            await until(()=>playing(1),'read-only native next did not switch');
        }else{
            await until(()=>f.s.listeners.has(Inputs.CENTER_FIELD)&&f.s.listeners.has('statusSearchSwitch1'),'native daemon never subscribed to steering-wheel and panel buttons');
            await until(()=>app.hello().player.serviceControls,'raw provider authority was never published');
            // Direct panel path works even if no buttonEventForward ever arrives.
            f.s.feed(Inputs.CENTER_FIELD,{[Inputs.CENTER_FIELD]:13});f.s.feed(Inputs.CENTER_FIELD,{[Inputs.CENTER_FIELD]:0});
            await until(()=>playing(1),'panel next did not switch without the GUI');
            // Generation changes, but service raw controls remain armed.
            f.s.feed('statusSearchSwitch1',{[Inputs.FIELD]:17});f.s.feed('statusSearchSwitch1',{[Inputs.FIELD]:0});
            await until(()=>playing(0),'wheel previous did not switch after a track change');
            if(mode==='forward-rw'){
                await until(()=>app.player.audio.mediaButtons.active&&app.player.audio.mediaButtons.active.current(),'forwarding not rearmed');
                assert.strictEqual(f.s.listeners.get('buttonEventForward').length,1,'reuse the native subscription instead of adding a second one');
                f.s.feed(Inputs.CENTER_FIELD,{[Inputs.CENTER_FIELD]:13});
                f.s.feed('buttonEventForward',{button:'ITEM_NEXT',action:'PRESS'});f.s.feed('buttonEventForward',{button:'ITEM_NEXT',action:'RELEASE'});
                await until(()=>playing(1),'forwarded next did not switch');
                f.s.feed(Inputs.CENTER_FIELD,{[Inputs.CENTER_FIELD]:0});
                await delay(50);assert(playing(1),'one physical press seen by both paths must switch only once');
                await until(()=>app.player.audio.mediaButtons.active.current(),'forwarding generation remained stale');
                f.s.feed('buttonEventForward',{button:'ITEM_NEXT',action:'PRESS'});f.s.feed('buttonEventForward',{button:'ITEM_NEXT',action:'RELEASE'});
                await until(()=>playing(2),'second forwarded next did not switch');
            }
        }
        const before=f.calls.filter(c=>c[0]==='playFile').length;
        const ourFile=f.s.path;f.s.path='/peer/same-route.m4a';
        f.s.feed(Inputs.CENTER_FIELD,{[Inputs.CENTER_FIELD]:13});f.s.feed(Inputs.CENTER_FIELD,{[Inputs.CENTER_FIELD]:0});
        f.s.feed('buttonEventForward',{button:'ITEM_PREV',action:'PRESS'});f.s.feed('buttonEventForward',{button:'ITEM_PREV',action:'RELEASE'});
        await delay(60);await app.player.chain;
        assert.strictEqual(f.calls.filter(c=>c[0]==='playFile').length,before,'buttons must not replace a foreign file on the same connection');
        f.s.path=ourFile;
        fixture.foreign(f,555,'/peer/ridetube.m4a');
        f.s.feed(Inputs.CENTER_FIELD,{[Inputs.CENTER_FIELD]:13});f.s.feed(Inputs.CENTER_FIELD,{[Inputs.CENTER_FIELD]:0});
        f.s.feed('buttonEventForward',{button:'ITEM_PREV',action:'PRESS'});f.s.feed('buttonEventForward',{button:'ITEM_PREV',action:'RELEASE'});
        await delay(80);await app.player.chain;
        assert.strictEqual(f.calls.filter(c=>c[0]==='playFile').length,before,'buttons must not control a foreign file');
        assert(!f.calls.some(c=>c[0]==='disconnect'&&c[1].mainConnectionID===555),'buttons must not steal a foreign route');
        assert(!require.cache[require.resolve('../service/pcm_audio')],'control repair must not load a PCM audio backend');
        console.log('PASS native controls '+mode+': daemon input, successive tracks, no GUI, foreign-owner guard');
    }finally{await app.close();}
}
(async()=>{for(const mode of ['raw','forward-rw','forward-ro'])await run(mode);U.remove(fixture.root);})().catch(error=>{console.error(error.stack);process.exitCode=1;});
