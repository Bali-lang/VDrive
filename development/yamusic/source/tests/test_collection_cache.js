'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const U=require('../service/util'),create=require('../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-collection-cache-')),events=[];
const track=id=>({type:'track',id:String(id),title:'Трек '+id,artist:'Исполнитель',durationMs:1000,available:true});
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}
const delay=()=>new Promise(r=>setTimeout(r,5));
let app,gate=deferred(),fail=false;
(async()=>{
    U.mkdir(path.join(root,'state'),0o700);U.write(path.join(root,'state/account.json'),{uid:'99',access_token:'fixture',expires_at:Date.now()+3600000},0o600);
    app=create({root,streaming:true,noSetuid:true,log:()=>{},emit:e=>events.push(e),freeBytes:()=>4*1024*1048576,
        pcmOptions:{pcmRoute:{init:async()=>{},owns:async()=>false,release:async()=>{}}},
        backend:async(method,args)=>{assert.strictEqual(method,'browse');if(fail)throw U.error('network unavailable','NETWORK');return gate.promise;}});
    app.warmCache.catalogue(0,{items:[track(1),track(2)],more:true});
    const refreshing=app.handle({cmd:'browse',section:'liked',page:0,rid:'first'});await delay();
    const cached=events.find(e=>e.ev==='browse'&&e.rid==='first');assert(cached&&cached.cached,'listing appears before the network response');assert.strictEqual(cached.items.length,2);
    gate.resolve({items:[track(3)],page:0,more:false});await refreshing;
    const replies=events.filter(e=>e.ev==='browse'&&e.rid==='first');assert.strictEqual(replies.length,2);assert.strictEqual(replies[1].items[0].id,'3');assert.strictEqual(app.warmCache.browse(0).items[0].id,'3');
    fail=true;await app.handle({cmd:'browse',section:'liked',page:0,rid:'offline-network'});assert(events.some(e=>e.rid==='offline-network'&&e.cached),'cached listing still arrives during network failure');
    fail=false;gate=deferred();const stale=app.handle({cmd:'browse',section:'liked',page:0,rid:'old-account'});await delay();
    app.account.logout();app.account.saved={uid:'100',access_token:'other',expires_at:Date.now()+3600000};app.account.serial++;
    gate.resolve({items:[track(99)],page:0,more:false});await stale;
    assert.strictEqual(app.warmCache.browse(0),null,'late old-account replies cannot populate the new account cache');
    assert(!events.some(e=>e.rid==='old-account'&&!e.cached&&e.ev==='browse'),'late replies never reach the replacement account UI');
    await app.close();app=null;
    const h=require('./test_ui').harness(),t=require('./test_ui').track;
    h.actions.nav('liked');let rid=h.last('browse').rid;
    h.emit({ev:'browse',rid,items:Array.from({length:30},(_,i)=>t(i+1)),page:0,more:true,cached:true});assert.strictEqual(h.state.items.length,30);
    h.emit({ev:'browse',rid,items:Array.from({length:30},(_,i)=>t(i+101)),page:0,more:true});assert.strictEqual(h.state.items[0].id,'101','fresh first page replaces cached rows');
    h.focus('row:27');h.actions.move(1);rid=h.last('browse').rid;
    h.emit({ev:'browse',rid,items:Array.from({length:30},(_,i)=>t(i+201)),page:1,more:true,cached:true});assert.strictEqual(h.state.items.length,60);
    h.emit({ev:'browse',rid,items:Array.from({length:30},(_,i)=>t(i+301)),page:1,more:true});assert.strictEqual(h.state.items.length,60,'refreshing a cached appended page never duplicates it');assert.strictEqual(h.state.items[30].id,'301');
    h.actions.nav('liked');rid=h.last('browse').rid;h.emit({ev:'browse',rid,items:[t(9)],page:0,more:false,cached:true});
    h.emit({ev:'error',rid,cmd:'browse',message:'No network'});assert.strictEqual(h.state.items[0].id,'9');assert.strictEqual(h.state.error,'','a refresh failure keeps the usable cached listing');h.close();
    console.log('PASS: cached collection before network, fresh replacement, network failure, account race and deduplicated page refresh');
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(async()=>{if(app)await app.close();U.remove(root);});
