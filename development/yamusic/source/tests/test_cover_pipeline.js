'use strict';
// Real daemon decoder/cache -> wire-shaped event -> app -> saved Display frame.
// CDN responses and GPU transport peer are fixtures; no vehicle is accessed.
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),cp=require('child_process');
const UI=require('./test_ui'),Record=require('../kit/runtime/record'),Canvas=require('../kit/runtime/canvas').Canvas;
const Display=require('../kit/runtime/display').Display,RenderClient=require('../kit/runtime/renderd').RenderClient;
const create=require('../service/daemon').create,U=require('../service/util');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'ym-cover-pipeline-'));
const png=new Canvas(40,30);png.clear('#1fa06e');
const fixtures=[{name:'png',bytes:png.png(),color:[31,160,110]}];
const ffmpeg=process.env.FFMPEG;
if(ffmpeg&&fs.existsSync(ffmpeg))fixtures.push({name:'jpeg',bytes:cp.execFileSync(ffmpeg,['-v','error','-f','lavfi','-i','color=c=0x2452aa:s=40x30','-frames:v','1','-f','image2pipe','-c:v','mjpeg','-']),color:[36,82,170]});
async function check(fixture){
    let seen=[],replay,softCalls=0,app,downloads=0;
    const h=UI.harness({images:Record,onCanvas:cv=>{const picture=cv.picture;cv.picture=function(id,x,y,w,height){seen.push({id,x,y,w,h:height});return picture.apply(this,arguments);};}});
    const gpu=new RenderClient('cover-pipeline', {info:()=>{},warn:()=>{}},{native:true}),packets=[];
    gpu._write=packet=>{packets.push(packet);return true;};gpu.ready=gpu.native=true;gpu.placement={x:0,y:0,w:1400,h:560,scale:1};
    const display=Object.create(Display.prototype);
    Object.assign(display,{gpu,log:{info:()=>{}},screen:{name:'VIEW'},ui:{isVisible:()=>true},active:()=>gpu.ready,ownable:()=>false,tickHandlers:[],
        _hmiBar:()=>{},_layoutChanged:()=>{},_stats:()=>{},shownT:Date.now()-3000});
    const item=Object.assign(UI.track(1),{cover:'https://avatars.yandex.net/get-fixture/'+fixture.name});
    const soft=(name,canvas)=>{softCalls++;replay=canvas;};
    function frame(){seen=[];display._send('VIEW_GFX',h.frame(),soft,false);}
    function colorAt(rect){const at=(Math.floor(rect.y+rect.h/2)*replay.w+Math.floor(rect.x+rect.w/2))*4;return Array.from(replay.d.slice(at,at+4));}
    function expected(rect){const pixel=colorAt(rect);for(let n=0;n<3;n++)assert(Math.abs(pixel[n]-fixture.color[n])<=4,fixture.name+' decoded cover did not reach HMI pixels: '+pixel);assert.strictEqual(pixel[3],255);}
    try{
        h.emit({ev:'player',state:'playing',item,index:0,total:180000,elapsed:1000,generation:9});h.state.mode='player';frame();
        assert.strictEqual(h.state.nativeImages,true);
        display._softIfNoTick();const placeholderCalls=softCalls;assert(placeholderCalls>0);
        app=create({root:path.join(root,fixture.name),engine:'native',noSetuid:true,log:()=>{},emit:event=>{if(event.ev==='cover')h.emit(JSON.parse(JSON.stringify(event)));},
            backend:async(method,args)=>{assert.strictEqual(method,'thumbnail');downloads++;return fixture.bytes.toString('base64');}});
        await app.handle({cmd:'cover',id:item.cover,url:item.cover});
        assert.strictEqual(downloads,1);assert(h.state.covers[item.cover],'daemon RGBA did not reach app');
        frame();const pid=h.state.covers[item.cover].pid,rect=seen.find(p=>p.id===pid);assert(rect,'native view never referenced decoded cover');
        display._softIfNoTick();assert.strictEqual(softCalls,placeholderCalls+1,'late image did not refresh the startup placeholder');expected(rect);
        const upload=packets.find(packet=>packet.readUInt32LE(0)===10&&packet.readUInt32LE(8)===pid);assert(upload&&upload.length===20+230400,'real native upload missing');
        for(let i=0;i<5;i++){h.advance(150);frame();display._softIfNoTick();}
        assert.strictEqual(softCalls,placeholderCalls+1,'ordinary animation must not redraw an identical HMI cover');
        gpu.ready=gpu.native=false;display._lost();expected(rect);
        await app.close();app=null;
        const cold=[];app=create({root:path.join(root,fixture.name),engine:'native',noSetuid:true,log:()=>{},emit:event=>cold.push(event),backend:async()=>{throw Error('cold cover cache must not use network');}});
        await app.handle({cmd:'cover',id:item.cover,url:item.cover});assert(cold.some(event=>event.ev==='cover'),'cold cache failed');
        assert(!cold.some(event=>event.ev==='cover_error'));console.log('PASS cover pipeline '+fixture.name+': daemon worker, app RGBA, native upload, delayed HMI fallback, GPU loss and cold cache');
    }finally{clearInterval(display.keepTimer);gpu.close();h.close();if(app)await app.close();}
}
(async()=>{for(const fixture of fixtures)await check(fixture);U.remove(root);})().catch(error=>{console.error(error.stack);U.remove(root);process.exitCode=1;});
