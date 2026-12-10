'use strict';
const assert=require('assert'),Queue=require('../service/image_queue').ImageQueue,Bridge=require('../service/bridge').Bridge;
(async()=>{
 const q=new Queue(),order=[];let release;
 const first=q.run(()=>new Promise(resolve=>{release=resolve;}),{priority:0});await Promise.resolve();
 const background={priority:0},promoted={priority:0};
 const a=q.run(()=>order.push('background'),background),b=q.run(()=>order.push('promoted-current'),promoted),c=q.run(()=>order.push('visible'),{priority:1});promoted.priority=2;
 release();await Promise.all([first,a,b,c]);assert.deepStrictEqual(order,['promoted-current','visible','background']);
 let done;const active=q.run(()=>new Promise(r=>{done=r;}),{priority:0});await Promise.resolve();
 const rejected=q.run(()=>{throw new Error('must not run');},{priority:0}).catch(e=>e.code);q.close();assert.strictEqual(await rejected,'CANCELLED');done();await active;
 const bridge=new Bridge({});bridge.pump=()=>{};bridge.pending=[{owner:'cover-ahead-1'}];bridge.promote('cover-ahead-1','cover-current-1');assert.strictEqual(bridge.priority(bridge.pending[0]),2);assert.strictEqual(bridge.priority({owner:'cover-ahead-2'}),0);
 console.log('PASS: single decoder queue prioritizes current artwork, promotes queued prefetch and cancels safely');
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
