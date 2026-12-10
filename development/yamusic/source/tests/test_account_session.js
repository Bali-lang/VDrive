'use strict';
const assert=require('assert'), fs=require('fs'), os=require('os'), path=require('path');
const create=require('../service/daemon').create,U=require('../service/util');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-session-')),events=[];
function deferred(){let resolve,reject;const promise=new Promise((r,j)=>{resolve=r;reject=j;});return {promise,resolve,reject};}
const browse=deferred(),started=deferred(),oldRefresh=deferred(),refreshStarted=deferred();
let nextUid='11';
const app=create({root,noSetuid:true,audio:{release:async()=>{}},log:()=>{},emit:e=>events.push(e),
    backend:async(method,args)=>{
        if(method==='auth_start')return {device_code:'fixture',code:'TEST',url:'https://example.invalid/',interval:1,expires_in:300};
        if(method==='auth_poll')return {state:'signed_in',credentials:{access_token:'fixture',refresh_token:'fixture',expires_at:Date.now()+3600000}};
        if(method==='profile')return {uid:nextUid,name:'Fixture'};
        if(method==='auth_refresh'){
            if(args.credentials.uid==='22'){refreshStarted.resolve();return oldRefresh.promise;}
            return {access_token:'fresh',expires_at:Date.now()+3600000};
        }
        if(method==='browse'){started.resolve();return browse.promise;}
        throw Error('Unexpected '+method);
    }});
async function login(uid){
    nextUid=uid;await app.handle({cmd:'auth_start'});app.account.pending.next=0;
    await app.handle({cmd:'auth_poll'});assert.strictEqual(app.account.snapshot().uid,uid);
}
(async()=>{
    await login('11');
    const reading=app.handle({cmd:'browse',section:'liked',rid:'old'});await started.promise;
    await app.handle({cmd:'logout'});await login('22');const previous=events.length;
    browse.reject(U.error('Old session expired','AUTH_INVALID'));await reading;
    assert.strictEqual(app.account.snapshot().uid,'22','late rejection logged out the replacement account');
    assert(!events.slice(previous).some(e=>e.ev==='error'||e.ev==='account'));
    app.account.saved.expires_at=0;
    const refreshing=app.handle({cmd:'browse',section:'liked',rid:'old-refresh'});await refreshStarted.promise;
    await app.handle({cmd:'logout'});await login('33');app.account.saved.expires_at=0;
    const currentRefresh=app.account.credentials();
    oldRefresh.reject(U.error('Old refresh token expired','AUTH_INVALID'));await refreshing;
    assert.strictEqual((await currentRefresh).uid,'33','replacement account must refresh independently');
    assert.strictEqual(app.account.snapshot().uid,'33');
    // A provider invalidation of the current session still signs the user out.
    await app.handle({cmd:'browse',section:'liked',rid:'current'});assert(!app.account.snapshot().connected);
    console.log('PASS: stale lookup and refresh errors spare a replacement session, current invalidation signs out');
})().catch(error=>{console.error(error.stack);process.exitCode=1;}).then(async()=>{await app.close();U.remove(root);});
