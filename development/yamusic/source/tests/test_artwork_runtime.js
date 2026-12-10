'use strict';
// Real app handlers, widget callbacks, Recorder, and native picture transport.
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os'),vm=require('vm');
const UI=require('./test_ui'),Record=require('../kit/runtime/record');
const widgetModule={module:{exports:{}},require:name=>{assert.strictEqual(name,'./kit/canvas');return require('../kit/runtime/canvas');}};
vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../apps/maga_yamusic/widget.js'),'utf8'),widgetModule);
const Widget=widgetModule.module.exports;
const RenderClient=require('../kit/runtime/renderd').RenderClient;
const rgba=n=>Buffer.alloc(240*240*4,n).toString('base64');
const item=n=>Object.assign(UI.track(n),{cover:'artwork:'+n});
function widgetScenario(){
    const widget={active:()=>true,onChange:()=>{},onTap:()=>{},loop:()=>{}};
    const h=UI.harness({widgetModule:Widget,widget:widget});
    try{
        h.state.player={state:'playing',item:item(1),index:0};
        h.emit({ev:'cover',id:'artwork:1',w:240,h:240,rgba:rgba(31)});
        h.state.mode='collection';h.state.items=Array.from({length:8},(_,i)=>item(i+10));h.frame();
        const first=h.commands.filter(c=>c.cmd==='cover' && c.url==='artwork:10').length;
        assert.strictEqual(first,1);
        // A visible widget receives time/player updates while the page is open.
        // It must not discard the list's request/retry bookkeeping.
        h.emit({ev:'player',state:'playing',item:item(1),index:0,elapsed:1000,total:180000});
        h.emit({ev:'cover_error',id:'artwork:10',code:'NETWORK'});
        h.advance(5100);h.frame();
        assert.strictEqual(h.commands.filter(c=>c.cmd==='cover' && c.url==='artwork:10').length,first+1,
            'widget updates cannot suppress retries for visible collection artwork');
    }finally{h.close();}
}
function nativeBudgetScenario(){
    const folder=fs.mkdtempSync(path.join(os.tmpdir(),'ym-artwork-wire-')),file=path.join(folder,'wire.bin');
    const h=UI.harness({images:Record,waveAsset:true});
    const client=new RenderClient('artwork_regression',{info:()=>{},warn:()=>{}},{file:file,native:true});
    try{
        client.connect();client.place({x:0,y:0,w:1600,h:520,scale:1,ox:0,oy:0});client.frame(h.frame());
        for(let i=1;i<=90;i++){
            h.state.mode='player';h.state.player={state:'playing',item:item(i),index:0};
            h.emit({ev:'cover',id:'artwork:'+i,w:240,h:240,rgba:rgba(i)});
            client.frame(h.frame());
            assert(h.state.covers['artwork:'+i],'current artwork must survive cache replacement');
        }
        client.close();
        const bytes=fs.readFileSync(file),pictures=new Set();let at=0;
        while(at+8<=bytes.length){
            const type=bytes.readUInt32LE(at),length=bytes.readUInt32LE(at+4),body=at+8;
            if(type===10){
                pictures.add(bytes.readUInt32LE(body));
                assert.strictEqual(length,12+bytes.readUInt32LE(body+4)*bytes.readUInt32LE(body+8)*4);
            }
            at=body+length;
        }
        assert(pictures.size<=64,'native renderer allows 64 pictures including cover backdrops and the home image; got '+pictures.size);
    }finally{
        client.close();h.close();if(fs.existsSync(file))fs.unlinkSync(file);fs.rmdirSync(folder);
    }
}
function queueScenario(){
    const h=UI.harness();
    try{
        h.state.mode='player';h.state.player={state:'playing',item:item(1),index:0};
        h.emit({ev:'cover',id:'artwork:1',w:240,h:240,rgba:rgba(1)});h.frame();
        h.emit({ev:'queue',items:[item(1),item(2)],index:0,revision:2});h.frame();
        assert(h.commands.some(c=>c.cmd==='cover' && c.url==='artwork:2'),'queue change requests the next cover without changing current track');
        h.actions.nav('liked');const rid=h.last('browse').rid;
        h.emit({ev:'browse',rid:rid,section:'liked',items:[item(10)],page:0,more:false,cached:true});h.frame();
        h.emit({ev:'cover',id:'artwork:10',w:240,h:240,rgba:rgba(10)});h.frame();
        h.emit({ev:'browse',rid:rid,section:'liked',items:[item(11)],page:0,more:false});h.frame();
        assert(h.commands.some(c=>c.cmd==='cover' && c.url==='artwork:11'),'same-length cached/fresh results invalidate cover planning');
    }finally{h.close();}
}
function currentBackdropScenario(){
    const updates=[];
    const h=UI.harness({images:{setImage:(id,w,h,data)=>{
        Record.setImage(id,w,h,data);
        if(w===128&&h===128)updates.push({id,data});
    }}});
    function deliver(n,value){h.emit({ev:'cover',id:'artwork:'+n,w:240,h:240,rgba:rgba(value)});}
    function select(n){h.emit({ev:'player',state:'playing',item:item(n),index:0,elapsed:0,total:180000});}
    try{
        h.state.mode='collection';select(1);deliver(1,35);deliver(2,170);h.frame();
        assert.strictEqual(updates.length,0,'list thumbnails have no background textures');
        h.visible(false);h.state.mode='player';h.frame();assert.strictEqual(updates.length,0);
        h.visible(true);h.frame();assert.strictEqual(updates.length,1);
        const first=updates[0];assert(first.data.length===128*128*4);
        select(2);h.frame();assert.strictEqual(updates.length,2);
        assert.strictEqual(updates[1].id,first.id);assert(!updates[1].data.equals(first.data));
        h.frame();deliver(2,170);h.frame();assert.strictEqual(updates.length,2,'unchanged cover keeps its texture');
        deliver(2,200);h.frame();assert.strictEqual(updates.length,3,'same URL with changed pixels refreshes the background');
        select(1);h.frame();assert.strictEqual(updates.length,4);assert(updates[3].data.equals(first.data));
        h.visible(false);deliver(1,55);h.frame();assert.strictEqual(updates.length,4);
        h.visible(true);h.frame();assert.strictEqual(updates.length,5);
        assert.strictEqual(new Set(updates.map(update=>update.id)).size,1,'one picture ID for every player background');
    }finally{h.close();}
}
function rendererRetryScenario(){
    const client=new RenderClient('image-retry',{info:()=>{},warn:()=>{}},{native:true}),sent=[];
    client.connected=client.ready=client.native=true;client.placement={};client._write=bytes=>{sent.push(bytes);return true;};
    const r=new Record.Recorder(1600,520);Record.setImage(8,240,240,Buffer.alloc(230400,15));r.picture(8,20,20,240,240,12);
    const count=()=>sent.filter(bytes=>bytes.readUInt32LE(0)===10).length;
    function fail(text){const p=Buffer.from(text),b=Buffer.alloc(p.length+8);b.writeUInt32LE(103,0);b.writeUInt32LE(p.length,4);p.copy(b,8);client._data(b);}
    const original=Date.now;let now=original();Date.now=()=>now;
    try{
        client.frame(r);assert.strictEqual(count(),1);
        fail('image 8: the GPU refused it');for(let i=0;i<20;i++)client.frame(r);
        assert.strictEqual(count(),1,'a refusal cannot cause an upload on every animation frame');
        now+=2500;client.frame(r);assert.strictEqual(count(),2,'the same image retries after a temporary native refusal');
        fail('image: the GPU refused it (out of memory?)');now+=16000;client.frame(r);
        assert.strictEqual(count(),3,'unscoped image errors also invalidate transport state');
        fail('unsupported draw opcode');now+=16000;client.frame(r);assert.strictEqual(count(),3,'non-image errors do not reupload textures');
        fail('image 8: out of memory');Record.setImage(8,240,240,Buffer.alloc(230400,16));client.frame(r);
        assert.strictEqual(count(),4,'a replacement image is independent of the failed version');
        client._reset();client.frame(r);assert.strictEqual(count(),5,'renderer reconnect immediately uploads the current image again');
    }finally{Date.now=original;client.close();}
}
const scenarios={widget:widgetScenario,queue:queueScenario,render:rendererRetryScenario,budget:nativeBudgetScenario,backdrop:currentBackdropScenario};
if(process.argv[2])scenarios[process.argv[2]]();else Object.keys(scenarios).forEach(name=>scenarios[name]());
console.log('PASS: real widget/list retries, same-length queue refresh, bounded GPU recovery and native texture replacement');
