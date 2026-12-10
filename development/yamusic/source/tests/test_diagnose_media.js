'use strict';
const assert=require('assert'),D=require('../tools/diagnose_media'),fs=require('fs'),EventEmitter=require('events');
const W='de.bmw.infotainment.controlelements.SteeringWheelPushButton';
async function run(){
    const logs=[],log=(kind,value)=>logs.push({kind:kind,value:value}),interfaces={};
    ['DynamicMediaPlayer','OnlineEntertainmentApp','HmiMediaState','MediaSource','MediaPlayer'].forEach(name=>{
        interfaces['test.'+name]={instances:{'1':1},methods:{setCurrentItem:{id:19,in:{type:'Track'},out:{type:'Result'}}},
            fields:{coverArt:{getter:{id:3},setter:{id:4},notifier:{id:0x8003},schema:{type:'Track'}}}};
    });
    const catalog={interfaces:interfaces,datatypes:{Track:{title:'String',artist:'Artist'},Artist:{name:'String'},Result:{t:'Enum',e:{OK:0}}}};
    const names=D.inspect(catalog,log);assert.strictEqual(names.length,5);
    assert(logs.some(row=>row.kind==='master.datatype' && row.value.name==='Artist'));
    assert(logs.some(row=>row.kind==='master.interface' && row.value.entry.fields.coverArt.setter.id===4),'master writers are described without invoking them');
    let manifest;
    D.describe(catalog,'test.MediaPlayer','1',(db,m)=>{manifest=m;return {'test.MediaPlayer':{}};});
    const request=manifest.proxies['test.MediaPlayer'];assert.strictEqual(request.attributes.coverArt,'rs');
    assert(!request.methods && Object.keys(request.attributes).every(k=>/^[rs]+$/.test(request.attributes[k])));
    assert(!JSON.stringify(D.shape({token:'SECRET_TOKEN',coverArt:Buffer.alloc(230400),url:'https://x/?token=SECRET_TOKEN'})).includes('SECRET_TOKEN'));
    assert.strictEqual(D.parse(['--service-root','/installed/service','--window-ms','1000']).windowMs,1000);
    assert.throws(()=>D.parse(['--window-ms','999999']));assert.throws(()=>D.parse(['--service-root','relative']));

    const callbacks={},calls=[],specs=[
        {iface:W,instance:'1',desc:{serviceId:1,instances:{'1':1},fields:{statusRotarySteps:{event:{id:0x8001}},statusRotaryPress:{event:{id:0x8002}}}}},
        {iface:'test.HmiMediaState',instance:'HMI_CID',desc:{instances:{HMI_CID:2},fields:{coverArt:{getter:{id:2},event:{id:0x8002}}}}}
    ];
    const binding={buildProxy:async(desc,instance)=>({
        init:async()=>calls.push('init'),subscribeToAvailability:async cb=>cb(false),isAvailable:async()=>true,
        subscribe:async o=>{callbacks[o.name]=o.onReceive;calls.push('subscribe:'+o.name);},
        getValue:async()=>({token:'SECRET_TOKEN',cover:Buffer.alloc(500)}),
        shutdown:async()=>calls.push('shutdown'),
        setValue:()=>{throw new Error('setter forbidden');},callMethod:()=>{throw new Error('method forbidden');}
    })};
    await D.observe(binding,specs,log,async()=>{
        for(let i=0;i<45;i++)callbacks.statusRotarySteps({operationStepsKnurlSteeringWheel:128});
        callbacks.statusRotaryPress({operationPushButtonKnurlSteeringWheel:'RAENDELRAD_GEDRUECKT'});
        callbacks.coverArt({token:'SECRET_TOKEN',cover:'https://x/?token=SECRET_TOKEN'});
    });
    assert.strictEqual(logs.filter(row=>row.kind==='rotary.BEFORE_GUARDS').length,41,'raw callbacks are independent of provider/ownership guards and capped');
    const counts=logs.filter(row=>row.kind==='notifications.counts')[0].value;
    assert.strictEqual(counts[W+'/1/statusRotarySteps'],45);assert.strictEqual(calls.filter(v=>v==='shutdown').length,2);
    assert(!JSON.stringify(logs).includes('SECRET_TOKEN'));

    const bytes=Buffer.alloc(20);bytes.write('YMWH');bytes.writeUInt16LE(1,4);
    [0x1234,1,0x8001,0x8002].forEach((id,i)=>bytes.writeUInt16LE(id,6+2*i));
    const stat={size:20,uid:0,mode:0o100644,mtime:new Date(1000),isFile:()=>true};let closes=0,flags;
    const io={openSync:(name,f)=>{flags=f;return 5;},fstatSync:()=>stat,
        readSync:(fd,b)=>{bytes.copy(b);return 20;},closeSync:()=>{closes++;}};
    assert(D.leaseReport('/lease',()=>1100,io).valid);assert(flags&fs.constants.O_NOFOLLOW);
    assert(!D.leaseReport('/lease',()=>1800,io).valid);stat.uid=1;assert(!D.leaseReport('/lease',()=>1100,io).valid);stat.uid=0;
    bytes.writeUInt16LE(0xb508,6);assert(!D.leaseReport('/lease',()=>1100,io).valid);assert.strictEqual(closes,4);

    const peer=new EventEmitter(),sent=[];peer.write=b=>{sent.push(JSON.parse(b.slice(5).toString()));return true;};peer.destroy=()=>{};
    const probe=D.rendererProbe('/read-only',log,{connect:()=>peer});peer.emit('connect');
    function packet(value){const body=Buffer.from(JSON.stringify(value)),b=Buffer.alloc(body.length+5);b.writeUInt32LE(body.length+1,0);b[4]=0x4a;body.copy(b,5);return b;}
    peer.emit('data',packet({ev:'hello',backend:'id7',targets:'hud:800x480',text:1,preload:1}));
    peer.emit('data',packet({ev:'target',target:'hud',state:'loaded',rendering:'none'}));
    peer.emit('data',packet({ev:'status',text:'target hud loaded token=SECRET_TOKEN\nslot 0x200 status 2'}));
    assert.deepStrictEqual(sent.map(v=>v.op),['hello','status'],'renderer diagnostic makes no layers or setters');
    assert(logs.some(row=>row.kind==='renderer.target' && row.value.state==='loaded' && row.value.rendering==='none'));
    probe.close();assert(!JSON.stringify(logs).includes('SECRET_TOKEN'));
    console.log('PASS: master signatures/types, read-only generated proxies, raw notifications before guards, bounded/redacted diagnostics, native lease and renderer readiness');
}
module.exports={run:run};
if(require.main===module)run().catch(e=>{console.error(e.stack);process.exitCode=1;});
