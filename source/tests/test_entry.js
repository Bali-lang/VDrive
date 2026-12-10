'use strict';
const assert=require('assert'),Entry=require('../kit/runtime/entry').Entry;
const turn=()=>new Promise(resolve=>setImmediate(resolve));
(async()=>{
    {
        const Display=require('../kit/runtime/display').Display,d=Object.create(Display.prototype);
        let visible=true,grabbed=true,claims=null;
        d.screen={name:'VIEW'};d.grabbing=true;d._lost=()=>{};
        d.ui={embedded:true,isVisible:n=>n==='VIEW',hasFocus:()=>true};
        d.gpu={embedded:true,grab:on=>{grabbed=on;},claim:rects=>{claims=rects;},show:on=>{visible=on;}};
        d.place={w:1280,h:480,scale:1};
        d.setNativeInput(true);d._syncVisible();d._grab();d._claimTabs([]);
        assert(!visible && !grabbed);assert.deepStrictEqual(claims,[]);
        d.setNativeInput(false);d._claimTabs([]);
        assert(visible && grabbed && claims.length===1,'controller and surface return after the BMW dialog closes');
    }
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
    let tileCalls=0,mappedCalls=0;
    const tile=new Entry({prepare:async()=>{},open:async()=>{tileCalls++;throw new Error('INVALID_UUID');},
        openMapped:async()=>{mappedCalls++;},shown:()=>{},error:e=>{throw e;}});
    await tile.tap('tile');await tile.tap('tile');
    assert.strictEqual(tileCalls,1);assert.strictEqual(mappedCalls,1);
    tile.forgetTap();await tile.tap('tile');
    assert.strictEqual(tileCalls,2);assert.strictEqual(mappedCalls,2);
    console.log('PASS: cancel before/after HMI open, late completion dismissal, retry cancellation and genuine relaunch');
})().catch(e=>{console.error(e);process.exitCode=1;});
