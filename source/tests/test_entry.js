'use strict';
const assert=require('assert'),Entry=require('../kit/runtime/entry').Entry;
const turn=()=>new Promise(resolve=>setImmediate(resolve));
(async()=>{
    let prepare,open,opens=0,shown=0,closes=0;
    const e=new Entry({prepare:()=>new Promise(resolve=>{prepare=resolve;}),open:()=>{opens++;return new Promise(resolve=>{open=resolve;});},shown:()=>shown++,close:()=>{closes++;return Promise.resolve();},error:e=>{throw e;}});
    const pending=e.open('tile',6);await turn();e.cancel();prepare();await pending;
    assert.strictEqual(opens,0,'cancelled resource preparation never opens the HMI window');assert.strictEqual(shown,0);
    const next=e.open('tile',6);await turn();prepare();await turn();assert.strictEqual(opens,1);
    e.cancel();open();await next;assert.strictEqual(shown,0);assert(closes>0,'late completed HMI open is dismissed');
    const actual=e.open('tile',6);await turn();prepare();await turn();open();await actual;assert.strictEqual(shown,1,'a real later launch is allowed');
    const beforeCloses=closes;
    const stale=e.open('tile',6);await turn();const oldPrepare=prepare;e.cancel();
    const newer=e.open('tile',6);await turn();prepare();await turn();open();await newer;
    oldPrepare();await stale;assert.strictEqual(closes,beforeCloses,'cancelled older preparation cannot close a genuine newer launch');
    let attempts=0;const retries=new Entry({prepare:()=>Promise.resolve(),open:()=>{attempts++;return Promise.reject(new Error('INVALID_UUID'));},shown:()=>{},close:()=>Promise.resolve(),error:()=>{}});
    await retries.open('tile',6);assert(retries.timer);retries.cancel();await new Promise(resolve=>setTimeout(resolve,850));assert.strictEqual(attempts,1,'cancel removes the 800ms launcher retry');
    console.log('PASS: cancel before/after HMI open, late completion dismissal, retry cancellation and genuine relaunch');
})().catch(e=>{console.error(e);process.exitCode=1;});
