'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const Account=require('../service/account').Account;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vk-auth-code-'));
const qr={url:'https://qr.vk.ru/ca?q=test-only',expires:180,session:{token:'anonymous-test-only',hash:'hash-test-only'}};
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return{promise,resolve,reject};}
function fixture(name,request){
    const events=[],file=path.join(root,name+'.json');
    const account=new Account({file:file,pollMs:600000,request:request,emit:e=>events.push(e),save(){},changed(){},stop:async()=>{}});
    return {account:account,events:events,file:file};
}
async function ready(account){await account.start();await account.poll(account.pending);assert.strictEqual(account.state,'code_required');}
(async()=>{
    const poll=deferred(),validation=deferred();let polls=0,codes=0,profiles=0;
    const f=fixture('serialized',async method=>{
        if(method==='auth_start')return qr;
        if(method==='auth_poll')return ++polls===2 ? poll.promise : {state:'code_required'};
        if(method==='auth_code'){
            codes++;return codes===1 ? validation.promise : {state:'signed_in',credential:{token:'one-use-confirmed-test'}};
        }
        if(method==='profile'){
            if(++profiles===1)throw new Error('profile network interruption');
            return {user_id:5,name:'Confirmed fixture'};
        }
    });
    await ready(f.account);const pending=f.account.pending;
    const running=f.account.poll(pending);const first=f.account.code('123456'),second=f.account.code('123456');
    assert.strictEqual(codes,0,'code waits for the in-flight status request');
    poll.resolve({state:'code_required'});await running;await Promise.resolve();
    assert.strictEqual(codes,1,'double submit produces one validation request');
    await f.account.poll(pending);assert.strictEqual(polls,2,'polling stays paused during validation');
    validation.reject(Object.assign(new Error('Incorrect confirmation code'),{vkCode:100}));
    await Promise.all([first,second]);
    assert.strictEqual(f.account.state,'code_required');assert.strictEqual(f.account.pending,pending);
    await f.account.poll(pending);assert.strictEqual(f.account.error,'Incorrect confirmation code','status polling must retain code error');
    await f.account.code('654321');
    assert.strictEqual(f.account.state,'waiting','a granted session waits for profile recovery, not another code');
    assert(pending.credential);const before=polls;
    await f.account.poll(pending);
    assert.strictEqual(polls,before,'never consume the code grant twice');
    assert.strictEqual(f.account.state,'signed_in');assert(fs.existsSync(f.file));
    assert(!JSON.stringify(f.events).includes('one-use-confirmed-test'));

    const oldPoll=deferred();let oldPolls=0,lateCodes=0;
    const cancelled=fixture('cancel-queue',async method=>{
        if(method==='auth_start')return qr;
        if(method==='auth_poll')return ++oldPolls===1 ? {state:'code_required'} : oldPoll.promise;
        lateCodes++;return {state:'waiting'};
    });
    await ready(cancelled.account);const previous=cancelled.account.pending;
    const active=cancelled.account.poll(previous),queued=cancelled.account.code('123456');
    cancelled.account.cancel();oldPoll.resolve({state:'code_required'});await Promise.all([active,queued]);
    assert.strictEqual(lateCodes,0,'cancel discards a queued confirmation before it reaches VK');
    assert.strictEqual(cancelled.account.state,'cancelled');assert(!fs.existsSync(cancelled.file));

    for(const code of [3,5,1114,1116,1117]){
        const failed=fixture('error-'+code,async method=>{
            if(method==='auth_start')return qr;
            if(method==='auth_poll')return {state:'code_required'};
            throw Object.assign(new Error('VK fixture error '+code),{vkCode:code});
        });
        await ready(failed.account);await failed.account.code('123456');
        assert.strictEqual(failed.account.state,code===3?'error':'expired');
        assert.strictEqual(failed.account.pending,null);
    }
    const late=deferred();
    const closed=fixture('cancel-code',async method=>{
        if(method==='auth_start')return qr;
        if(method==='auth_poll')return {state:'code_required'};
        return late.promise;
    });
    await ready(closed.account);const submit=closed.account.code('123456');closed.account.cancel();
    late.resolve({state:'signed_in',credential:{token:'cancelled-test-token'}});await submit;
    assert.strictEqual(closed.account.state,'cancelled');assert(!fs.existsSync(closed.file));
    console.log('PASS: serialized poll/code, duplicate suppression, invalid-code retry and persistent error, direct one-use grant/profile recovery, cancellation and terminal VK errors');
})().catch(error=>{console.error(error.stack||error);process.exitCode=1;})
    .then(()=>fs.rmSync(root,{recursive:true,force:true}));
