'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),U=require('../service/util'),create=require('../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-trusted-tags-')),calls=[];
U.mkdir(path.join(root,'state'),0o700);U.write(path.join(root,'state/account.json'),{uid:'99',access_token:'fixture',expires_at:Date.now()+3600000},0o600);
const trusted={type:'track',id:'42',title:'Ответ Яндекса',artist:'Исполнитель',albumTitle:'Альбом'};
const app=create({root:root,noSetuid:true,log:()=>{},backend:async(method,args)=>{
    calls.push({method:method,args:args});
    if(method==='browse')return {items:[trusted],section:'liked',page:0,more:false};
    if(method==='download')return {bytes:10};
    throw new Error('Unexpected request '+method);
}});
(async()=>{
    await app.handle({cmd:'browse',section:'liked',rid:'fixture'});
    await app.player.o.call('download',{id:'42',path:'unused',verifiedTrack:{id:'42',title:'Подмена из IPC'}},'player-file-fixture');
    const args=calls.find(call=>call.method==='download').args;
    assert.strictEqual(args.verifiedTrack.title,trusted.title,'only trusted server metadata is reused by the audio worker');
    assert.strictEqual(calls.length,2,'known catalogue metadata does not require another /tracks request');
    await app.close();U.remove(root);
    console.log('PASS: trusted browse metadata is reused for prefetch; IPC titles cannot replace native tags');
})().catch(async error=>{console.error(error.stack);process.exitCode=1;await app.close();U.remove(root);});
