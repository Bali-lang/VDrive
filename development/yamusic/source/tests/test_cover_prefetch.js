'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),U=require('../service/util'),create=require('../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-prepared-art-')),worker=path.join(root,'image.js'),events=[],network=[],log=[];
fs.writeFileSync(worker,"process.stdin.resume();process.stdin.on('end',()=>process.stdout.write(Buffer.alloc(230400,83)));\n");
let app;
(async()=>{
    app=create({root:root,noSetuid:true,node22:process.execPath,imageWorker:worker,log:message=>log.push(message),emit:event=>events.push(event),backend:async(method,args)=>{
        network.push({method:method,args:args});assert.strictEqual(method,'thumbnail');return 'fixture-jpeg';
    }});
    const item={id:'1',cover:'https://avatars.yandex.net/fixture/300x300'};
    await Promise.all([app.player.o.prepareArtwork(item),app.player.o.prepareArtwork(item)]);
    assert.strictEqual(network.length,1,'parallel current/ahead preparation coalesces image download and decode');
    assert.strictEqual(events.filter(e=>e.ev==='cover').length,1,'the decoded ahead image is pushed once before it becomes visible');
    assert.strictEqual(events[0].id,item.cover);assert.strictEqual(Buffer.from(events[0].rgba,'base64').length,230400);
    await app.player.o.prepareArtwork(item);assert.strictEqual(events.filter(e=>e.ev==='cover').length,1,'subsequent planning never uploads the same RGBA repeatedly');
    await app.handle({cmd:'cover',url:item.cover,id:item.cover});assert.strictEqual(network.length,1,'opening the prepared track makes no image request');
    app.player.items=[{id:'2',title:'private fixture',cover:''},{id:'3',cover:''}];app.player.index=0;
    app.player.emit();app.player.emit();app.player.index=1;app.player.emit();
    assert.deepStrictEqual(log.filter(message=>message.indexOf('current artwork')===0),
        ['current artwork no-url track=2','current artwork no-url track=3']);
    await app.close();app=null;
    const cold=[];app=create({root:root,noSetuid:true,node22:process.execPath,imageWorker:worker,log:()=>{},emit:event=>cold.push(event),backend:async()=>{throw new Error('No image request allowed after cold restart');}});
    await app.handle({cmd:'cover',url:item.cover,id:item.cover});
    assert(cold.some(e=>e.ev==='cover'&&e.id===item.cover),'decoded covers survive service restart without network or another decoder');
    assert(!cold.some(e=>e.ev==='error'||e.ev==='cover_error'));await app.close();app=null;
    console.log('PASS: current/ahead artwork coalescing, pushed before selection, zero repeated downloads/uploads, persistent decoded cover after cold restart');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).then(async()=>{if(app)await app.close();U.remove(root);});
