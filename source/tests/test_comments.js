'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const app = require('../apps/maga_vkvideo/comments');
const view = require('../apps/maga_vkvideo/comments_view');
const api = require('../service/daemon');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(),'vdrive-comments-'));
function remove(dir) {
    fs.readdirSync(dir).forEach(name => {
        const child = path.join(dir,name);
        if (fs.lstatSync(child).isDirectory()) remove(child); else fs.unlinkSync(child);
    });
    fs.rmdirSync(dir);
}
async function check() {
    const state = {mode:'player',player:{id:api.key('-12_3')},connected:true,capabilities:['comments']};
    const messages = [], focus = [];
    const panel = app.create(state,m => {messages.push(m);return true;},() => {},k => focus.push(k));
    const reply = (m,body) => panel.receive(Object.assign({},m,body));
    const latest = () => messages[messages.length-1];
    const row = {id:101,author:'Автор',text:'строка\n'.repeat(12),date:100,likes:5,replies:2};
    assert(panel.open());
    const first = latest();
    panel.sort();
    reply(first,{items:[row]});
    assert.strictEqual(state.comments.loading,true);
    const page = latest();
    reply(page,{items:[row],count:11,next:10});
    const cv = {card(){},text(){},roundRect(){},circle(){},strokeRoundRect(){},own:true,
        target(x,y,w,h,run,key,r,turn){this.body={run,key,turn};}};
    const helpers = {fit:(cv,s)=>s,published:()=>'сегодня',wrap:(cv,s)=>s.split('\n'),button(){}};
    function draw(){view.draw(cv,state,panel,helpers,972,97,606,354);}
    draw();assert(state.comments.textPages>1);assert.strictEqual(cv.body.key,'comments:body');
    cv.body.turn(1);assert.strictEqual(state.comments.textPage,1);
    cv.body.run();assert.strictEqual(latest().parent,row.id);
    const oldThread = latest();
    panel.close();
    assert.strictEqual(state.comments.textPage,1);
    assert.strictEqual(focus.pop(),'comments:thread');
    reply(oldThread,{items:[row]});
    assert.strictEqual(state.comments.parent,0);
    state.comments.textPage = state.comments.textPages-1;
    panel.move(1);assert.strictEqual(latest().offset,10);
    reply(latest(),{error:'Временная ошибка VK'});
    panel.retry();reply(latest(),{items:[Object.assign({},row,{id:102})],count:11,next:null});
    draw();
    panel.move(-1);
    assert.strictEqual(latest().offset,0);
    reply(latest(),{items:[row],count:11,next:10});draw();
    assert.strictEqual(state.comments.textPage,state.comments.textPages-1);
    state.player.id = api.key('4_7');
    panel.tick();assert.strictEqual(state.comments,null);
    assert(messages.every(m => m.cmd==='comments'));

    const waiting = [], events = [];
    const daemon = api.create({root:tmp,wireguardInstalled:false,player:{noSetuid:true,log(){}},
        backend:(method,data) => {
            if(method==='home')return Promise.resolve([{vk_id:'-12_3',title:'VK'}]);
            assert.strictEqual(method,'comments');
            assert.strictEqual(data.vk_id,'-12_3');
            return new Promise(resolve=>waiting.push(resolve));
        }});
    daemon.emit = e=>events.push(e);
    const command = m=>daemon.onLine(JSON.stringify(m));
    await command({cmd:'feed',which:'home'});
    const stale = command(first), newer = command(page);
    waiting[1]({items:[row],count:1,next:null});await newer;
    waiting[0]({items:[],count:0,next:null});await stale;
    assert.deepStrictEqual(events.filter(e=>e.ev==='comments').map(e=>e.requestId),[page.requestId]);
    const network = command(first);
    await command({cmd:'network',mode:'direct'});
    waiting[2]({items:[row],count:1,next:null});await network;
    const client = command(page);
    daemon.client={};
    waiting[3]({items:[row],count:1,next:null});await client;
    assert.strictEqual(events.filter(e=>e.ev==='comments').length,1);
    await command(Object.assign({},first,{parent:-1}));assert(events.pop().error);
    // The account change callback advances the same network generation used by the comments guard.
    const accountRoot = path.join(tmp,'accounts'), messagesByAccount = [];
    let finishComments, userId = 1, signOutStops = 0;
    const accounts = api.create({root:accountRoot,wireguardInstalled:false,player:{noSetuid:true,log(){}},
        backend:async method=>{
            if(method==='auth_start')return {url:'https://qr.vk.ru/test',expires:60,session:{}};
            if(method==='auth_poll')return {state:'signed_in',credential:{token:'test-only-'+userId,user_id:userId}};
            if(method==='profile')return {user_id:userId,name:'Тест'};
            assert.strictEqual(method,'comments');
            return new Promise(resolve=>{finishComments=resolve;});
        }});
    accounts.stop=()=>{signOutStops++;};
    accounts.emit=e=>messagesByAccount.push(e);
    accounts.library()[first.id]={vk_id:'-12_3'};
    const issue=m=>accounts.onLine(JSON.stringify(m));
    const guestPage=issue(page);
    await issue({cmd:'auth_start'});
    await accounts.account.poll(accounts.account.pending);
    finishComments({items:[row],count:1,next:null});await guestPage;
    const userPage=issue(first);
    await issue({cmd:'sign_out'});
    userId=2;
    await issue({cmd:'auth_start'});await accounts.account.poll(accounts.account.pending);
    finishComments({items:[row],count:1,next:null});await userPage;
    assert.strictEqual(accounts.account.cred.user_id,2);
    assert.strictEqual(signOutStops,1,'only explicit sign_out stops the player');
    assert(!messagesByAccount.some(e=>e.ev==='comments'),'guest and old account replies are discarded');
    // Exercise the real child reply handler: error 5 on ancillary reads must not stop playback.
    const expiry = api.create({root:path.join(tmp,'expired'),wireguardInstalled:false,
        player:{noSetuid:true,log(){}}});
    const credential = {token:'test-only-expired',user_id:2};
    expiry.account.cred = credential;
    expiry.account.o.save(credential);
    expiry.account.state = 'signed_in';
    expiry.state = 'playing';
    expiry.cur = {id:first.id};
    expiry.library()[first.id] = {vk_id:'-12_3'};
    let stopped = 0;
    expiry.stop = () => { stopped++; expiry.state='idle'; };
    expiry.emit = e=>events.push(e);
    expiry.spawnFetchUid = () => require('child_process').spawn(process.execPath,['-e',
        'process.stdin.resume();process.stdin.on("end",()=>console.log(JSON.stringify({ok:false,code:5,error:"Истекла сессия VK"})))']);
    await expiry.onLine(JSON.stringify(first));
    assert(events.pop().error.includes('сессия VK'));
    assert.strictEqual(expiry.account.state,'signed_in');
    assert.strictEqual(expiry.account.cred,credential);
    assert.strictEqual(stopped,0);
    assert.strictEqual(expiry.state,'playing');
    console.log('PASS VK comments: pages, replies, long text, touch/knob, stale request/network/socket isolation');
}
check().then(()=>remove(tmp),e=>{remove(tmp);console.error(e);process.exitCode=1;});
