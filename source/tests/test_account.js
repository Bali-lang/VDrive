'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const Account=require('../service/account').Account;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vk-account-test-'));
function fixture(name,request){
 const events=[],saved=[];let changes=0,stops=0;
 const options={file:path.join(root,name+'.json'),pollMs:600000,request:request,
   emit:e=>events.push(e),save:c=>saved.push(c),changed:()=>changes++,stop:async()=>{stops++;}};
 const account=new Account(options);
 return {account,options,events,saved,changes:()=>changes,stops:()=>stops};
}
const qr={url:'https://qr.vk.ru/ca?q=test-login',expires:180,session:{token:'anonymous-private-test',hash:'private-hash-test'}};
(async()=>{
 const signed=fixture('signed',async method=>method==='auth_start'?qr:method==='profile'?{user_id:5,name:'Test User'}:
   {state:'signed_in',credential:{token:'user-private-test',refresh_token:'refresh-private-test'}});
 await signed.account.start();
 assert.strictEqual(signed.account.status().state,'waiting');
 await signed.account.poll(signed.account.pending);
 assert.strictEqual(signed.account.status().state,'signed_in');
 assert.strictEqual(fs.statSync(signed.options.file).mode&0o777,0o600);
 assert.strictEqual(signed.changes(),1);
 assert(!JSON.stringify(signed.events).includes('private-test'));
 assert(!JSON.stringify(signed.events).includes('private-hash'));
 signed.account.close();
 const restored=new Account(signed.options);
 assert.strictEqual(restored.cred.token,'user-private-test');
 assert.strictEqual(restored.status().name,'Test User');
 await restored.signOut();
 assert(!fs.existsSync(signed.options.file));assert.strictEqual(signed.saved.pop(),null);
 assert.strictEqual(signed.stops(),1);
 const late={};late.promise=new Promise(resolve=>{late.resolve=resolve;});
 const cancelled=fixture('cancel',async method=>method==='auth_start'?qr:late.promise);
 await cancelled.account.start();
 const poll=cancelled.account.poll(cancelled.account.pending);
 cancelled.account.cancel();late.resolve({state:'signed_in',credential:{token:'late-private-test'}});await poll;
 assert.strictEqual(cancelled.account.cred,null);assert(!fs.existsSync(cancelled.options.file));
 const offline=fixture('offline',async method=>{
   if(method==='auth_start')return qr;
   throw new Error('network offline');
 });
 await offline.account.start();const pending=offline.account.pending;await offline.account.poll(pending);
 assert.strictEqual(offline.account.pending,pending);
 assert.strictEqual(offline.account.status().state,'waiting');
 offline.account.close();
 let grantCalls=0,profileCalls=0;
 const retryProfile=fixture('retry-profile',async method=>{
   if(method==='auth_start')return qr;
   if(method==='auth_poll'){
     grantCalls++;assert.strictEqual(grantCalls,1,'do not consume a granted code twice');
     return {state:'signed_in',credential:{token:'one-use-private-test'}};
   }
   if(++profileCalls===1)throw new Error('network offline during profile validation');
   return {user_id:7,name:'Recovered User'};
 });
 await retryProfile.account.start();const retryPending=retryProfile.account.pending;
 await retryProfile.account.poll(retryPending);
 assert.strictEqual(retryProfile.account.pending,retryPending);assert(!retryProfile.account.cred);
 await retryProfile.account.poll(retryPending);
 assert.strictEqual(retryProfile.account.state,'signed_in');assert.strictEqual(grantCalls,1);
 assert(!JSON.stringify(retryProfile.events).includes('one-use-private-test'));
 retryProfile.account.close();
 const code=fixture('code',async method=>method==='auth_start'?qr:method==='auth_poll'?{state:'code_required'}:{state:'waiting'});
 await code.account.start();await code.account.poll(code.account.pending);
 assert.strictEqual(code.account.state,'code_required');
 await code.account.code('123456');assert.strictEqual(code.account.state,'waiting');code.account.close();
 console.log('PASS: private persisted account, restart, logout, cancelled stale grant, offline retry including one-use grant, confirmation code; UI never sees tokens');
})().catch(error=>{console.error(error);process.exitCode=1;}).finally(()=>fs.rmSync(root,{recursive:true,force:true}));
