'use strict';
// Exercise the installed directory layout, real mgu.run, signals, Display, socket
// framing, UI connection, daemon and Audio. Only the HMI, addon, renderer peer
// and music responses are fixtures. No account or network is used.
const assert=require('assert'),fs=require('fs'),net=require('net'),os=require('os'),path=require('path');
const Module=require('module'),Events=require('events'),cp=require('child_process');
const U=require('../service/util'),Audio=require('../service/audio').Audio,create=require('../service/daemon').create;
const root=path.resolve(__dirname,'..'),mode=process.argv[2],pcm=mode==='pcm'||mode==='pcm-ro';
const pageHistory = mode==='embed' || mode==='layer-back' || mode==='raw-back';
if(!mode){
    for(const variant of ['full','raw','controller','rhmi','pcm','pcm-ro','embed','layer-back','raw-back']){
        const run=cp.spawnSync(process.execPath,[__filename,variant],{stdio:'inherit',timeout:16000});
        if(run.status!==0)process.exit(1);
    }
    process.exit(0);
}
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-controls-'));
const appDir=path.join(tmp,'oap_fixture'),js=path.join(appDir,'source/javascript'),kit=path.join(js,'kit');
const data=path.join(appDir,'data'),defs=path.join(appDir,'someipInterfaces'),gen=path.join(tmp,'src-gen');
[data,defs,kit,gen,path.join(appDir,'rhmiData/resources')].forEach(p=>U.mkdir(p,0o700));
function copyFiles(src,dst){
    fs.readdirSync(src).forEach(n=>{
        const file=path.join(src,n),out=path.join(dst,n);
        if(fs.statSync(file).isDirectory())fs.symlinkSync(file,out);
        else fs.copyFileSync(file,out);
    });
}
copyFiles(path.join(root,'kit/runtime'),kit);copyFiles(path.join(root,'apps/maga_yamusic'),js);
fs.copyFileSync(path.join(js,'app.json'),path.join(kit,'app-spec.json'));
U.write(path.join(appDir,'rhmiData/application.json'),{application:{entryPoints:[]}});
const spec=require(path.join(js,'app.json')),vol='org.genivi.am.commandinterface.CommandControl';
const front='de.bmw.infotainment.controlelements.FrontCCU',wheel='de.bmw.infotainment.controlelements.SteeringWheelPushButton';
const mp='de.bmw.infotainment.entertainment.mediaplayer.MediaPlayer',levelField='operationPushButtonAudioAutomaticTuningSteeringWheel';
const events={},availability={},log=[],calls=[],opens=[],components={},noop=()=>{},done=()=>Promise.resolve();
const sdkLog={info:t=>log.push(t),warn:t=>log.push(t),error:t=>log.push(t),debug:noop};
const native={state:'PLAYER_STATE_STOP',route:null,file:null,at:0,forward:['STOP']};
const en={PLAY:0,PAUSE:1,STOP:2,ITEM_NEXT:3,ITEM_PREV:4};
const rocker={t:'Enum',n:levelField,e:{RELEASE:0,SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS:1,SUCHLAUF_AUFWAERTS_MENUE_SKIP_RECHTS:2,SIGNAL_UNBEFUELLT:3}};
Object.keys(spec.signals).forEach(iface=>{
    const d={name:iface,fields:{},events:{},methods:{}};
    Object.keys(spec.signals[iface]).filter(k=>k[0]!=='_').forEach(k=>{d.fields[k]={getter:{id:1},event:{id:32769},schema:{t:'Struct',e:k==='statusSearchSwitch1'?[rocker]:[]}};});
    if(iface===vol){
        d.events.volumeChanged={schema:{t:'Struct',e:[{n:'sinkID',t:'UInt16'},{n:'volume',t:'Int16'}]}};
        d.methods.getListMainSinks={};d.events.sinkMuteStateChanged={};
    }
    U.write(path.join(defs,iface.replace(/\./g,'_')+'.json'),d);
});
let inNotifier=false,online=false;
function feed(name,v){assert(events[name],name+' subscribed');inNotifier=true;try{events[name](v);}finally{inNotifier=false;}}
const binding={buildProxy:async(d,inst)=>{
    const media=d.serviceId===0xB042,cc=d.serviceId===0xB020;
    assert.strictEqual(inst,media?'OapGenericMedia':'1');
    return {
        init:done,isAvailable:async()=>d.name===vol?online:true,
        subscribeToAvailability:async fn=>{availability[d.name]=fn;fn(d.name===vol?online:true);},
        subscribe:async sub=>{assert(!inNotifier);const prior=events[sub.name];events[sub.name]=prior?value=>{prior(value);sub.onReceive(value);}:sub.onReceive;},
        getValue:async name=>{
            assert(!inNotifier,'addon re-entered from its own callback: '+name);
            if(name==='listOfMainConnections')return {connections:native.route?[Object.assign({},native.route)]:[]};
            if(name==='currentItemTime')return {elapsed:Date.now()-native.at,total:180000};
            if(name==='playerState')return {state:native.state==='PLAYER_STATE_PLAY'?1:2};
            if(name==='currentItemPath')return {path:native.file};
            if(name==='configureButtonEventForwarding')return native.forward.slice();
            if(name==='statusCarSpeed2')return {speedVehicleCentreOfGravity:0};
            if(name==='statusRotaryEncoderState')return {frontRotaryEncoderOperation:65535,frontRotaryEncoderPushButton:15,frontRotaryEncoderDeflection:15};
            throw new Error('unexpected getter '+name);
        },
        setValue:async(name,v)=>{assert(media);assert(mode!=='pcm-ro','getter-only firmware is never written');assert.strictEqual(name,'configureButtonEventForwarding');native.forward=v.slice();},
        callMethod:async(name,args)=>{
            assert(!inNotifier,'addon call from its own callback');calls.push(name);
            if(name==='getListMainSources')return {listMainSources:[{sourceID:1046,name:'OAPGenericMedia'}]};
            if(name==='getListMainSinks'){if(pcm)return {listMainSinks:[{sinkID:1024,name:'MediaSink_Front'},{sinkID:1,name:'MainSink'}]};throw new Error('no catalogue on this boot');}
            if(name==='connect'){assert(cc);native.route={mainConnectionID:7,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'};return {mainConnectionID:7,amError:'E_OK'};}
            if(name==='disconnect'){assert(cc);native.route=null;return {amError:'E_OK'};}
            if(name==='playFile'){assert(media);assert(fs.existsSync(args.path));native.file=args.path;opens.push(args.path);native.state='PLAYER_STATE_PLAY';native.at=Date.now();return {EntError:'OK'};}
            if(name==='sendButtonEvent'){assert.deepStrictEqual(args,{button:'STOP',action:'PRESS'});native.state='PLAYER_STATE_STOP';return {EntError:'OK'};}
            throw new Error('unexpected method '+name);
        },shutdown:done
    };
}};
const pages=[],nativeMoves=[],visibility=[];let mapped,renderMode;
const resources={createResourceHandles:done,getResourceHandle:()=>1,destroyResourceHandles:done};
class OnlineApp extends Events {
    constructor(){super();const rhmi=this.rhmiApplication=new Events();
        rhmi.getResourceBundle=()=>resources;
        if(pageHistory){
            rhmi.mapEntryState=async(uuid,state)=>{mapped=state;};
            rhmi.openEntryState=async()=>{pages.push(mapped);mapped.emit('visible',{visible:true});};
            rhmi.openState=async state=>{
                nativeMoves.push('open');pages.push(state);state.emit('visible',{visible:true});
            };
            rhmi.closeState=async state=>{
                nativeMoves.push('close');assert.strictEqual(pages.pop(),state);state.emit('visible',{visible:false});
                if(pages.length)pages[pages.length-1].emit('focus',{focus:true});
            };
        }
        rhmi.getByName=name=>{
            if(!components[name]){
                const c=components[name]=new Events();c.setProperty=async(k,v)=>{c[k]=v;};c.setValue=done;c.updateResources=done;c.getId=()=>1;
            }
            return components[name];
        };
    }
    start(){return done();} initialized(){return done();}
    registerActive(){return done();} registerInactive(){return done();}
}
const original=Module._load;
Module._load=function(name){if(name==='oap-sdk')return {OnlineApp,logging:{getSDKLogger:()=>sdkLog}};if(name==='someip')return binding;return original.apply(this,arguments);};
const delay=ms=>new Promise(resolve=>setTimeout(resolve,ms));
async function until(predicate,what){
    const until=Date.now()+3500;
    do{if(predicate())return;await delay(8);}while(Date.now()<until);
    throw new Error('Timed out: '+what+'\n'+log.slice(-12).join('\n'));
}
const track=i=>({id:String(i),type:'track',title:'Demo '+i,artist:'Fixture',available:true,durationMs:180000});
const tracks=Array.from({length:9},(_,i)=>track(i+1));
const pictures=new Map(),drawnPictures=new Set(),artwork={};
if(pcm)tracks.forEach(t=>{t.cover='https://avatars.mds.yandex.net/get-fixture/'+(Number(t.id)%2?'red.jpg':'green.png');});
function message(type,body){const b=Buffer.alloc(8+body.length);b.writeUInt32LE(type,0);b.writeUInt32LE(body.length,4);body.copy(b,8);return b;}
function words(...n){const b=Buffer.alloc(4*n.length);n.forEach((v,i)=>b.writeUInt32LE(v,i*4));return b;}
const R={READY:0x4d520101,STATE:0x4d520102,CCU:0x4d520103,GRAB:0x4d520002};
let socket,renderer,service,screen,ctx,music,seq=0,counter=600,frames=0,place,claim,grab,shown,lastFrame,serviceStarted=false;
function rendererPeer(s){
    socket=s;let buf=Buffer.alloc(0);
    s.on('data',data=>{
        buf=Buffer.concat([buf,data]);
        while(buf.length>=8 && buf.length>=8+buf.readUInt32LE(4)){
            const type=buf.readUInt32LE(0),len=buf.readUInt32LE(4),p=buf.slice(8,8+len);buf=buf.slice(8+len);
            if(type===1){
                assert(p.toString().includes('proto=mgu-render/1'));
                const caps=4+(mode==='controller'?0:1)+(['raw','raw-back','rhmi'].includes(mode)?0:2);
                s.write(message(R.READY,words(1,mode==='embed'?3:1,caps,108,82,1790,638,108,82,1790,638,4096,60000)));
                s.write(message(101,words(4,screen.w,screen.h,caps&1)));
            }else if(type===0x4d520001)renderMode=p.readUInt32LE(0);
            else if(type===2)place={x:p.readInt32LE(0),y:p.readInt32LE(4),w:p.readInt32LE(8),h:p.readInt32LE(12),scale:p.readFloatLE(16)};
            else if(type===3){shown=!!p.readUInt32LE(0);visibility.push(shown);s.write(message(R.STATE,words(1,+shown,+shown)));}
            else if(type===10){
                const id=p.readUInt32LE(0),w=p.readUInt32LE(4),h=p.readUInt32LE(8);
                assert.strictEqual(p.length,12+w*h*4);
                if(w===240 && h===240)pictures.set(id,Array.from(p.slice(12,16)));
            }else if(type===7){
                frames++;lastFrame=Buffer.from(p);drawnPictures.clear();
                for(let i=0;i+28<=p.length;i+=4){
                    if(p.readUInt32LE(i)===18 && p.readFloatLE(i+12)>300 && p.readFloatLE(i+16)===p.readFloatLE(i+12)){
                        const pid=p.readUInt32LE(i+24);
                        if(pictures.has(pid))drawnPictures.add(pid);
                    }
                }
            }
            else if(type===9 && p.readUInt32LE(0)>0)claim={x:p.readFloatLE(4),y:p.readFloatLE(8),w:p.readFloatLE(12),h:p.readFloatLE(16)};
            else if(type===R.GRAB)grab=!!p.readUInt32LE(0);
        }
    });
}
function knob(delta,pressed){
    counter=(counter+delta)&65535;
    if(mode==='raw' || mode==='raw-back'){feed('statusRotaryEncoderState',{frontRotaryEncoderOperation:counter,frontRotaryEncoderPushButton:pressed?'DREHGEBER_KURZ_GEDRUECKT':'KEINE_BETAETIGUNG',frontRotaryEncoderDeflection:'MITTELSTELLUNG'});return;}
    const b=Buffer.alloc(8);b[0]=++seq&255;b.writeUInt16BE(counter,1);b[3]=pressed?1:0;socket.write(message(R.CCU,b));
}
function press(){knob(0,true);knob(0,false);}
function touch(key){
    const box=ctx.display.pageTargets.find(t=>t.key===key);assert(box,key);
    tapAt(box.x+box.w/2,box.y+box.h/2);
}
function tapAt(x,y){
    assert(claim && x>=claim.x && x<claim.x+claim.w && y>=claim.y && y<claim.y+claim.h,'renderer would pass this touch to HMI');
    for(const phase of [1,3]){const b=Buffer.alloc(12);b.writeUInt32LE(phase,0);b.writeFloatLE(x,4);b.writeFloatLE(y,8);socket.write(message(105,b));}
}
async function isPlaying(id){await until(()=>music.state.player.state==='playing' && music.state.player.item.id===String(id) && native.file.includes('/'+id+'-') && !service.player.opening,'playFile '+id);}
async function run(){
    process.env.MGU_YAMUSIC_SOCKET=path.join(tmp,'music.sock');process.env.MGU_RENDERD_SOCKET=path.join(tmp,'render.sock');
    screen=mode==='controller'?{w:1280,h:480}:{w:1920,h:720};
    renderer=net.createServer(rendererPeer);await new Promise(r=>renderer.listen(process.env.MGU_RENDERD_SOCKET,r));
    const stateDir=path.join(tmp,'service/state');U.mkdir(stateDir,0o700);U.write(path.join(stateDir,'account.json'),{access_token:'fixture',uid:'1',expires_at:Date.now()+3600000});
    const opts={srcGen:gen,catalog:path.join(tmp,'missing'),etcDir:tmp,someip:binding,log:noop};
    const descriptors=await new Audio(opts,{}).descriptions(),d=descriptors.MediaPlayer;
    d.fields.currentItemPath={getter:{id:14}};
    d.fields.configureButtonEventForwarding={getter:{id:520},setter:{id:536},schema:{t:'ArrayD',e:{t:'Enum',e:en}}};
    d.events.buttonEventForward={schema:{t:'Struct',e:[{n:'button',t:'Enum',e:en},{n:'action',t:'Enum',e:{PRESS:0,RELEASE:1}}]}};
    if(mode==='pcm-ro')delete d.fields.configureButtonEventForwarding.setter;
    U.write(path.join(gen,mp.replace(/\./g,'_')+'.json'),d);
    if(pcm){
        cp.execFileSync(process.env.FFMPEG||'/tmp/vkvideo-dev/ffmpeg',['-v','error','-f','lavfi','-i','sine=frequency=600:sample_rate=48000:duration=180','-ac','2','-c:a','libmp3lame','-b:a','128k',path.join(tmp,'tone.mp3')]);
        const ffmpeg=process.env.FFMPEG||'/tmp/vkvideo-dev/ffmpeg';
        cp.execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','sine=frequency=880:sample_rate=44100:duration=180','-ac','2','-c:a','flac',path.join(tmp,'tone.flac')]);
        artwork['red.jpg']=cp.execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color=c=red:s=40x30','-frames:v','1','-f','image2pipe','-c:v','mjpeg','-']).toString('base64');
        const canvas=new (require('../kit/runtime/canvas').Canvas)(32,32);canvas.clear('#219846');artwork['green.png']=canvas.png().toString('base64');
        descriptors.CommandControl.methods.getListMainSources={};descriptors.CommandControl.methods.getListMainSinks={};
        opts.controlDescriptions={};for(const name of [wheel,'de.bmw.infotainment.controlelements.CenterStack'])opts.controlDescriptions[name]=U.read(path.join(defs,name.replace(/\./g,'_')+'.json'));
        opts.pcmDescriptions={'org.genivi.am.commandinterface.CommandControl':descriptors.CommandControl};
    }
    service=create({streaming:pcm,node22:process.env.NODE22||'/tmp/ridetube-proxy-dev/node-v22.23.4-linux-x64/bin/node',pcmOptions:pcm?{python:'python3',pcmSink:'file:'+path.join(tmp,'output.pcm')}:undefined,
        emit:e=>{if(pcm && e.ev==='player' && e.state==='playing' && service && service.player.media){native.file=service.player.media.path;opens.push(native.file);}},
        root:path.join(tmp,'service'),socket:process.env.MGU_YAMUSIC_SOCKET,noSetuid:true,log:t=>log.push(t),
        audioOptions:Object.assign({},opts,{audioStartWaitMs:600,audioSeekPollMs:12,log:t=>log.push(t)}),handoff:async()=>calls.push('handoff'),
        backend:async(name,args)=>{
            if(name==='browse')return {items:args.section==='personal'?[{type:'playlist',personalKey:args.id,id:'1:500',title:'Personal'}]:tracks,page:0,more:false};
            if(name==='thumbnail')return artwork[path.basename(args.url)];
            if(name==='stream'){
                const flac=Number(args.id)%2===0,source={codec:flac?'flac':'mp3',quality:flac?'lossless':'nq'};
                const song=fs.readFileSync(path.join(tmp,flac?'tone.flac':'tone.mp3'));fs.writeFileSync(args.path,song);U.write(args.path+'.done',{});
                U.write(args.path+'.json',{bytes:song.length,availableMs:180000,complete:true,durationMs:180000,source});
                return {bytes:song.length,durationMs:180000,source};
            }
            if(name==='download'){fs.writeFileSync(args.path,'fixture');return {durationMs:180000};}
            throw new Error(name);
        }});
    await service.start();serviceStarted=true;
    // Capture only the real startup result and observations. The callbacks below
    // are all installed by the production entry point and invoked by their peers.
    const mgu=require(path.join(kit,'mgu')),start=mgu.run;let boot;
    mgu.run=impl=>(boot=start({start:c=>{music=impl.start(c);return music;}}));
    require(path.join(js,'main'));ctx=await boot;
    if(mode==='raw-back'){
        await until(()=>ctx.display.gpu.ready && events.statusRotaryEncoderState,'FrontCCU subscription');
        knob(0,false);
        await until(()=>ctx.display.rawController && !ctx.display.gpu.info.controller,'direct controller sample');
    }
    if(pageHistory){
        await ctx.ui.entry.open('fixture');
        assert.strictEqual(mapped,components.EMBED_0);
    }else components.VIEW.emit('visible',{visible:true});
    await until(()=>shown && frames && ctx.display.gpu.inFront && music.state.account.connected && events.statusRotaryEncoderState,'screen ready');
    if(pageHistory){
        assert.strictEqual(renderMode,mode==='embed'?2:1);
        assert.strictEqual(place.x,mode==='embed'?108:0);
        assert.strictEqual(place.w,mode==='embed'?1790:screen.w);
        touch('nav:collection');await until(()=>pages.length===2 && ctx.display.pageTargets.some(t=>t.key==='row:0'),'embedded collection');
        touch('row:0');await isPlaying(1);await until(()=>pages.length===3,'embedded player');
        const index=visibility.length;
        function back(){
            const child=pages.pop();child.emit('focus',{focus:false});child.emit('visible',{visible:false});
            if(pages.length)pages[pages.length-1].emit('focus',{focus:true});
        }
        back();await until(()=>music.state.mode==='collection','hardware BACK to collection');
        back();await until(()=>music.state.mode==='home','hardware BACK to home');await delay(180);
        assert.deepStrictEqual(nativeMoves,['open','open']);
        assert(!visibility.slice(index).includes(false));assert.strictEqual(service.player.state,'playing');
        back();await until(()=>!shown,'BACK on root leaves BMW app');
        console.log('PASS '+mode+': negotiated mode and box, parent focus restores two pages, continuous rendering, root exit');return;
    }
    if(mode==='rhmi'){
        await until(()=>claim && claim.h===520,'RHMI graphic claim');
        assert.strictEqual(components.BTN_NEXT.Visible,1);assert(!grab);
        touch('nav:collection');await until(()=>ctx.display.pageTargets.some(t=>t.key==='row:0'),'standard-layout browse');
        touch('row:0');await isPlaying(1);
        components.BTN_NEXT.emit('action',{});await isPlaying(2);
        components.BTN_PREV.emit('action',{});await isPlaying(1);
        assert.strictEqual(calls.filter(c=>c==='connect').length,1);
        console.log('PASS rhmi: standard image target and both real RHMI action callbacks with no controller gate');
        return;
    }
    if(mode==='raw'){
        assert(!ctx.display.own());assert.strictEqual(components.BTN_NEXT.Visible,1);
        knob(0,false);
    }
    await until(()=>place && place.w===screen.w && music.state.viewport.h===600 && music.state.focus==='nav:home' && ctx.display.focusKey==='tgt:nav:home','native targets');
    assert.strictEqual(place.x,0);assert.strictEqual(place.y,0);assert.strictEqual(place.h,screen.h);
    if(mode!=='raw')assert(grab);else assert(!grab);
    const bottom=ctx.display.pageTargets.find(t=>t.key==='home:tile:0');assert(bottom.x>0);
    if(mode!=='controller'){await until(()=>claim && claim.h===600,'current full page claim');assert(claim.x>=0);assert(Math.abs(claim.x+claim.w-1600)<.01);}
    if(mode==='full'){
        await until(()=>music.state.homePersonal.premiere && music.state.homePersonal.premiere.item,'personal playlist metadata');
        const card=ctx.display.pageTargets.find(t=>t.key==='home:tile:1');
        let painted;
        await until(()=>{
            if(!lastFrame)return false;
            for(let i=0;i+32<lastFrame.length;i+=4){
                if(lastFrame.readUInt32LE(i)!==4 || lastFrame.readUInt32LE(i+24)!==0x8d95a2ff)continue;
                const x=lastFrame.readFloatLE(i+4)+lastFrame.readFloatLE(i+12)/2,y=lastFrame.readFloatLE(i+8)+lastFrame.readFloatLE(i+16)/2;
                if(x>card.x && x<card.x+card.w && y>card.y && y<card.y+card.h){painted={x,y};return true;}
            }return false;
        },'painted personal artwork icon lies inside its usable target');
        tapAt(painted.x,painted.y);await until(()=>ctx.display.focusKey==='tgt:row:0','tap at painted personal playlist');
        touch('nav:home');await until(()=>ctx.display.focusKey==='tgt:nav:home','return to home');
    }
    knob(0,false);knob(2,false);await until(()=>music.state.focus==='nav:collection','clockwise to library');
    press();await until(()=>ctx.display.focusKey==='tgt:row:0','library rows');
    knob(1,true);knob(0,false);await isPlaying(2); // turn and press in one FrontCCU sample
    if(pcm){
        feed('statusPushButtonSkip',{statusPushButtonSkip:'TASTE_SKIP_MINUS_RECHTS_BETAETIGT'});feed('statusPushButtonSkip',{statusPushButtonSkip:'KEINE_AKTION'});await isPlaying(3);
        feed('statusPushButtonSkip',{statusPushButtonSkip:'TASTE_SKIP_MINUS_LINKS_BETAETIGT'});feed('statusPushButtonSkip',{statusPushButtonSkip:'KEINE_AKTION'});await isPlaying(2);
        assert.strictEqual(service.player.source.codec,'flac');
        await until(()=>Array.from(drawnPictures).some(id=>pictures.get(id).join(',')==='33,152,70,255'),'green PNG pixels referenced on the native display during FLAC playback');
        touch('player:next');await isPlaying(3);assert.strictEqual(service.player.source.codec,'mp3');
        await until(()=>Array.from(drawnPictures).some(id=>{const c=pictures.get(id);return c[0]>230 && c[1]<15 && c[2]<15 && c[3]===255;}),'red JPEG pixels referenced on the native display during MP3 playback');
        touch('player:previous');await isPlaying(2);
        console.log('Real PNG and JPEG reached image uploads and large picture draws during FLAC/MP3 playback');
    }
    await until(()=>(mode==='pcm-ro'?service.player.audio.mediaButtons && service.player.audio.mediaButtons.active && service.player.audio.mediaButtons.active.observedOnly:native.forward.includes('ITEM_NEXT')) && ctx.display.focusKey==='tgt:player:toggle','native forwarding and player targets');
    // Turn, then press on a real on-screen transport key.
    knob(1,false);await until(()=>ctx.display.focusKey==='tgt:player:next','rotary transport target');press();await isPlaying(3);
    if(mode!=='controller'){
        if(pcm)await service.handle({cmd:'seek',ms:4000});else for(const elapsed of [1000,2300,3800,5100])feed('currentItemTime',{elapsed,total:180000});
        assert(service.player.elapsed>3000);touch('player:previous');await isPlaying(2);
        touch('player:next');await isPlaying(3);
    }
    await until(()=>service.player.audio.mediaButtons && service.player.audio.mediaButtons.active && service.player.audio.mediaButtons.active.current(),'native forwarding rearmed');
    if(pcm){
        await service.handle({cmd:'seek',ms:179000});await isPlaying(4);
        feed('buttonEventForward',{button:'ITEM_PREV',action:'PRESS'});feed('buttonEventForward',{button:'ITEM_PREV',action:'RELEASE'});await isPlaying(3);
    }
    feed('buttonEventForward',{button:'ITEM_NEXT',action:'PRESS'});feed('buttonEventForward',{button:'ITEM_NEXT',action:'RELEASE'});await isPlaying(4);
    feed('statusSearchSwitch1',{[levelField]:'SUCHLAUF_ABWAERTS_MENUE_SKIP_LINKS'});feed('statusSearchSwitch1',{[levelField]:'KEINE_AKTION'});await isPlaying(3);
    const uiGeneration=music.state.player.generation;
    const controlCount=()=>log.filter(text=>text.indexOf('media controls: wheel ')===0).length;
    const controlsBefore=controlCount();
    feed('statusPushButtonSkip',{statusPushButtonSkip:'TASTE_SKIP_MINUS_RECHTS_BETAETIGT'});
    music.state.player.generation+=1000;await delay(20);
    feed('statusPushButtonSkip',{statusPushButtonSkip:'KEINE_AKTION'});await delay(20);
    if(pcm){await isPlaying(4);assert(service.player.gen>uiGeneration,'raw service controls keep working when GUI generation is delayed');feed('statusPushButtonSkip',{statusPushButtonSkip:'TASTE_SKIP_MINUS_LINKS_BETAETIGT'});feed('statusPushButtonSkip',{statusPushButtonSkip:'KEINE_AKTION'});await isPlaying(3);}
    else {assert.strictEqual(controlCount(),controlsBefore,'native arrival snapshot rejects a press deferred across UI generation change');music.state.player.generation=uiGeneration;}
    feed('statusPushButtonSkip',{statusPushButtonSkip:'TASTE_SKIP_MINUS_RECHTS_BETAETIGT'});feed('statusPushButtonSkip',{statusPushButtonSkip:'KEINE_AKTION'});await isPlaying(4);
    feed('statusPushButtonSkip',{statusPushButtonSkip:'TASTE_SKIP_MINUS_LINKS_BETAETIGT'});feed('statusPushButtonSkip',{statusPushButtonSkip:'KEINE_AKTION'});await isPlaying(3);
    assert.strictEqual(calls.filter(c=>c==='handoff').length,1);assert.strictEqual(calls.filter(c=>c==='connect').length,1);
    assert.strictEqual(calls.filter(c=>c==='disconnect').length,0);
    const before=opens.length;
    if(mode==='raw'){components.BTN_NEXT.emit('action',{});await delay(40);assert.strictEqual(opens.length,before,'hidden RHMI action cannot duplicate the raw press');}
    native.route.connectionState='CS_SUSPENDED';
    feed('buttonEventForward',{button:'ITEM_PREV',action:'PRESS'});feed('statusSearchSwitch1',{[levelField]:2});feed('statusSearchSwitch1',{[levelField]:0});
    feed('statusPushButtonSkip',{statusPushButtonSkip:'TASTE_SKIP_MINUS_RECHTS_BETAETIGT'});feed('statusPushButtonSkip',{statusPushButtonSkip:'KEINE_AKTION'});
    await until(()=>log.some(t=>t.includes('ownership unconfirmed')),'foreign owner rejection');assert.strictEqual(opens.length,before);
    native.route.connectionState='CS_CONNECTED';
    if(mode==='controller'){ctx.focus('player:back');await until(()=>ctx.display.focusKey==='tgt:player:back','controller back target');press();}
    else touch('player:back');
    await until(()=>music.state.mode!=='player','volume is shown in the concept sidebar');
    online=true;availability[vol](true);await until(()=>calls.includes('getListMainSinks'),'volume catalogue attempt');
    const oldFrame=frames;feed('volumeChanged',{sinkID:1,volume:13});
    await until(()=>music.state.volume.value===13 && music.state.volume.available && frames>oldFrame,'native frame follows the confirmed BMW volume');
    const volumeFrame=frames;availability[vol](false);await until(()=>frames>volumeFrame && !music.state.volume.available,'volume disappears when the provider goes away');
    components.VIEW.emit('visible',{visible:false});await until(()=>!shown,'hidden');
    const focus=ctx.display.focusKey;knob(1,false);press();await delay(40);assert.strictEqual(ctx.display.focusKey,focus);
    await service.handle({cmd:'stop'});assert.deepStrictEqual(native.forward,['STOP'],'first configuration restored after multiple retained tracks');
    console.log('PASS '+mode+': SDK lifecycle, render socket PLACE/CLAIM/X_CCU, page controls, BMW volume, panel and wheel through real daemon and guarded '+(pcm?'PCM':'playFile')+'');
}
run().then(()=>finish(0),e=>{console.error(e.stack);return finish(1);});
async function finish(code){
    if(music)music.close();
    if(ctx && ctx.display.gpu)ctx.display.gpu.close();
    if(socket)socket.destroy();if(renderer)renderer.close();
    if(serviceStarted)await service.close();
    U.remove(tmp);process.exit(code);
}
