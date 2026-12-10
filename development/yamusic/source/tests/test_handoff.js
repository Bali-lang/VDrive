'use strict';
const assert=require('assert'),net=require('net'),fs=require('fs'),path=require('path'),os=require('os'),U=require('../service/util'),handoff=require('../service/handoff').stopOtherPlayer;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-handoff-')),file=path.join(root,'ctl.sock');let commands=0;
const server=net.createServer(socket=>{socket.on('error',()=>{});socket.on('end',()=>socket.destroy());socket.on('data',part=>{assert.strictEqual(JSON.parse(String(part)).cmd,'stop');commands++;socket.write('{"ev":"state","state":"idle"}\n');});});
(async()=>{
 await new Promise(resolve=>server.listen(file,resolve));assert.strictEqual(await handoff(file,()=>false),false);assert.strictEqual(commands,0);
 let current=true;const cancelled=handoff(file,()=>current);current=false;assert.strictEqual(await cancelled,false);assert.strictEqual(commands,0,'cancel between connection initiation and connect cannot send a foreign STOP');
 assert.strictEqual(await handoff(file,()=>true),true);assert.strictEqual(commands,1);assert.strictEqual(await handoff(path.join(root,'missing.sock')),false);
 await new Promise(resolve=>server.close(resolve));U.remove(root);console.log('PASS: actual Unix handoff, cancelled command never sends foreign STOP, explicit current play and missing-player fallback');
})().catch(e=>{console.error(e.stack);process.exitCode=1;server.close();U.remove(root);});
