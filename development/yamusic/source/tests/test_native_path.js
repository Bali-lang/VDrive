'use strict';
// Run separately from other tests that create a mediaengine process: the
// production idle probe requires exactly one decoder in /proc.
const assert=require('assert'),fs=require('fs'),path=require('path'),cp=require('child_process');
const fixture=require('./test_native_player'),U=require('../service/util'),trace=require('../service/trace');
const track={type:'track',id:'1',title:'One',durationMs:120000};
const privateName='/fixture/other-app/private-track.m4a',row=name=>({id:Buffer.alloc(3),name});
const route={mainConnectionID:41,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'};
const directory=path.join(fixture.root,'registration'),packs=[];
let daemon,engine;
async function test(){
    // Only pipes are inherited: a regular log file would be a foreign media FD.
    engine=cp.spawn('/usr/bin/python3',['-I','-c',"import ctypes,sys; ctypes.CDLL(None).prctl(15,b'mediaengine',0,0,0); print('ready',flush=True); sys.stdin.read()"]);
    await new Promise((ok,fail)=>{engine.stdout.once('data',ok);engine.once('error',fail);engine.once('exit',()=>fail(Error('decoder closed')));});
    const f=await fixture.harness({audioChannel:{directory,python:'/usr/bin/python3'},diagnosticWrite:text=>packs.push(text)});
    daemon=f.service;const a=daemon.player.audio;
    f.route.sourceID=route.sourceID;f.route.sinkID=route.sinkID;f.s.rows=[Object.assign({},route)];f.s.total=1;
    const play=()=>daemon.handle({cmd:'play',items:[track],index:0});
    const calls=()=>f.calls.filter(c=>['connect','disconnect','sendButtonEvent','playFile'].includes(c[0])).map(c=>c[0]);
    async function denied(reply){
        f.s.pathReply=()=>reply;const before=calls();await play();
        assert.strictEqual(daemon.player.state,'error');assert.deepStrictEqual(calls(),before);
        assert(!fs.existsSync(path.join(directory,'owner.json')));assert(!fs.existsSync(path.join(directory,'uncertain.json')));
    }
    await a.init();
    for(const reply of ['',[],{currentItemPath:[]}]){
        f.s.pathReply=()=>reply;assert.strictEqual(await a.currentPath(),'');
    }
    for(const reply of [privateName,{path:'file://'+privateName},[row(privateName)],{currentItemPath:[row('file://'+privateName)]}]){
        f.s.pathReply=()=>reply;assert.strictEqual(await a.currentPath(),privateName);
    }
    for(const reply of [null,{unrecognized:[]},[null],[{id:Buffer.alloc(1)}],[row('')],[row('file://')],[row(privateName),row(privateName)]]){
        f.s.pathReply=()=>reply;assert.strictEqual(await a.currentPath(),null);await denied(reply);
    }
    f.s.metadata=[{key:'ARTIST',value:{stringValue:'fixture-artist'}}];f.s.total=190000;f.s.time=150000;
    await denied([row(privateName)]); // STOP with retained metadata/clock, decoder has no regular FD.
    await denied([]);f.s.time=0;f.s.total=1;await denied([]);
    f.s.metadata=[];f.s.state='PLAYER_STATE_PAUSE';await denied([]);f.s.state='PLAYER_STATE_STOP';
    // A competing file can appear between the last idle sample and beforeFile.
    f.s.pathReply=()=>a.manager.borrowedIdle&&a.connId!==null?[row(privateName)]:[];
    await play();assert.strictEqual(daemon.player.state,'error');assert.deepStrictEqual(calls(),[]);
    assert(!fs.existsSync(path.join(directory,'uncertain.json')));
    f.s.pathReply=()=>({currentItemPath:f.s.path?[row('file://'+f.s.path)]:[]});
    await play();assert.strictEqual(daemon.player.state,'playing');assert(a.pathKnown);
    assert.deepStrictEqual(calls(),['playFile']);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(directory,'owner.json'))).conn,route.mainConnectionID);
    assert(await a.ownsPlayback());
    f.s.pathReply=()=>[row(a.file),row(privateName)];
    assert.strictEqual(await a.ownsPlayback(),false);
    assert.strictEqual(await a.canRetryFile({path:a.file},()=>true),false);
    const before=calls();await a.release();assert.deepStrictEqual(calls(),before);
    assert.strictEqual(f.s.rows[0].mainConnectionID,route.mainConnectionID);
    await daemon.close();daemon=null;
    const recorded=[].concat(...packs.map(text=>JSON.parse(text).events)).filter(e=>e.data.stage==='admission').map(e=>e.data.admission);
    for(const code of ['path_unknown','path_present','state','clock','metadata'])assert(recorded.includes(code),code);
    assert(!packs.join('').includes(privateName));assert(!packs.join('').includes('fixture-artist'));
    assert.deepStrictEqual(trace.clean({stage:'admission',admission:privateName}),{stage:'admission'});
    console.log('PASS native currentItemPath arrays: real admission/commit, changed path before open, ambiguous retry/release, private rejection diagnostics');
}
test().catch(error=>{console.error(error.stack);process.exitCode=1;}).then(async()=>{
    if(daemon)await daemon.close();if(engine)engine.stdin.end();U.remove(fixture.root);
});
