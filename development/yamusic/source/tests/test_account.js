'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path'),Account=require('../service/account').Account,U=require('../service/util');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-auth-')),events=[],calls=[];
function deferred(){let resolve;const promise=new Promise(r=>{resolve=r;});return {promise,resolve};}
let grant,profileFail=true,profileGate,startGate;
const a=new Account({stateDir:root,emit:e=>events.push(e),cancel:()=>{},call:async(method,args)=>{
    calls.push(method);
    if(method==='auth_start'){if(startGate)return startGate.promise;return {device_code:'private_device',code:'ABCD',url:'https://ya.ru/device',interval:5,expires_in:300};}
    if(method==='auth_poll'){if(grant)return grant.promise;return {state:'signed_in',credentials:{access_token:'private_music_token',refresh_token:'refresh_fixture',expires_at:Date.now()+1000000}};}
    if(method==='profile'){if(profileGate)return profileGate.promise;if(profileFail){profileFail=false;throw U.error('temporary network error','NETWORK');}return {uid:'99',name:'Тест',plus:true};}
    if(method==='auth_refresh')return {access_token:'new_private_music_token',refresh_token:'',expires_at:Date.now()+1000000};
    throw new Error('unexpected auth method');
}});
(async()=>{
    await a.start();assert.strictEqual(a.state().state,'waiting');
    await a.poll();assert(!calls.includes('auth_poll'),'poll obeys provider interval');
    a.pending.next=0;grant=deferred();const polling=a.poll();await a.poll();assert.strictEqual(calls.filter(x=>x==='auth_poll').length,1);
    grant.resolve({state:'signed_in',credentials:{access_token:'private_music_token',refresh_token:'refresh_fixture',expires_at:Date.now()+1000000}});grant=null;await polling;
    assert(!a.saved);assert(a.pending.candidate,'one-use grant survives a transient profile error');
    a.pending.next=0;await a.poll();assert(a.saved);assert.strictEqual(calls.filter(x=>x==='auth_poll').length,1,'do not consume a login grant twice');
    assert.strictEqual(fs.statSync(path.join(root,'account.json')).mode&0o777,0o600);
    assert(!JSON.stringify(events).includes('private_music_token'));assert(!JSON.stringify(events).includes('private_device'));
    a.saved.expires_at=1;const creds=await a.credentials();assert.strictEqual(creds.refresh_token,'refresh_fixture','refresh response may omit refresh_token');
    a.logout();assert(!fs.existsSync(path.join(root,'account.json')));
    await a.start();a.pending.next=0;profileGate=deferred();const late=a.poll();
    await Promise.resolve();await Promise.resolve();a.cancel();profileGate.resolve({uid:'99',name:'Late',plus:true});await late;
    assert(!a.saved);assert(!fs.existsSync(path.join(root,'account.json')),'cancelled profile cannot persist a delayed grant');
    profileGate=null;startGate=deferred();const first=a.start();a.cancel();startGate.resolve({device_code:'old',code:'OLD',url:'https://ya.ru/device',interval:5,expires_in:300});await first;
    assert.strictEqual(a.state().state,'signed_out');startGate=null;
    await a.start();a.pending.expires=1;await a.poll();assert.strictEqual(events.slice(-1)[0].state,'expired');
    a.close();U.remove(root);console.log('PASS: device polling interval/coalescing, private atomic session, grant/profile recovery, refresh, cancellation, logout and expiry');
})().catch(e=>{console.error(e.stack);a.close();U.remove(root);process.exitCode=1;});
