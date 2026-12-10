'use strict';
const assert=require('assert'),fs=require('fs'),net=require('net'),os=require('os'),path=require('path');
const create=require('../service/daemon').create,U=require('../service/util'),Canvas=require('../kit/runtime/canvas').Canvas;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-cold-art-'));
const song=id=>({type:'track',id,title:'Track '+id,artist:'Fixture',available:true,cover:'https://avatars.mds.yandex.net/get-fixture/'+id});
const first=song('1'),second=song('2'),events=[],api=[];
const bytes=Buffer.alloc(400,1),canvas=new Canvas(32,32);canvas.clear('#785432');const png=canvas.png().toString('base64');
let service,socket,cold=false;
function boot(){
    return create({root,socket:path.join(root,'test.sock'),streaming:true,noSetuid:true,freeBytes:()=>2*1024*1048576,
        node22:process.env.NODE22||'/tmp/ridetube-proxy-dev/node-v22.23.4-linux-x64/bin/node',log:()=>{},emit:e=>events.push(e),
        backend:async(method,args)=>{
            api.push(method);assert(!cold,'cold process attempted '+method);
            if(method==='thumbnail')return png;
            assert(['stream','download'].includes(method));fs.writeFileSync(args.path,bytes);
            return {bytes:bytes.length,durationMs:5000,source:{codec:'mp3',quality:'nq'}};
        }});
}
async function until(fn){
    const end=Date.now()+8500;
    while(!fn()){if(Date.now()>end)throw Error('timed out, backend calls '+api.join(','));await new Promise(r=>setTimeout(r,20));}
}
(async()=>{
    U.mkdir(path.join(root,'state'),0o700);U.write(path.join(root,'state/account.json'),{uid:'61',access_token:'fixture',expires_at:Date.now()+3600000});
    service=boot();service.warmCache.catalogue(0,{items:[first],more:false});
    await service.start();
    socket=net.createConnection(path.join(root,'test.sock'));socket.on('data',()=>{});
    await service.handle({cmd:'offline_add',items:[second]});
    await until(()=>service.offline.snapshot().count===1 && service.warmCache.has(first.id,'nq') && fs.readdirSync(path.join(root,'artwork')).filter(f=>f.endsWith('.rgba')).length===2);
    assert.strictEqual(api.filter(m=>m==='thumbnail').length,2);assert(api.includes('download')&&api.includes('stream'));
    assert.strictEqual(events.filter(e=>e.ev==='cover').length,0,'background cache fill does not push unsolicited pixels through IPC');
    socket.destroy();await service.close();service=null;
    cold=true;api.length=events.length=0;service=boot();
    await service.handle({cmd:'offline_configure',mode:'offline'});
    const local=service.offline.browse(0).items[0],warmed=service.warmCache.browse(0).items[0];
    for(const item of [local,warmed]){
        await service.handle({cmd:'cover',id:item.id,url:item.cover});
        const event=events.find(e=>e.ev==='cover'&&e.id===item.id);assert(event);
        const rgba=Buffer.from(event.rgba,'base64');assert.strictEqual(rgba.length,240*240*4);assert.deepStrictEqual(Array.from(rgba.slice(0,4)),[120,84,50,255]);
    }
    assert.deepStrictEqual(api,[]);console.log('PASS: manual download and idle warm-cache audio each persist decoded artwork, cold offline reads both without network or prior UI');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).then(async()=>{if(socket)socket.destroy();if(service)await service.close();U.remove(root);});
