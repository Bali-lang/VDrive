'use strict';
// Real local IPC and disk persistence; no vehicle or external network.
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os'),net=require('net');
const Connection=require('../../apps/maga_vkvideo/connection').Connection;
const wait=ms=>new Promise(r=>setTimeout(r,ms));
async function until(test){const end=Date.now()+1800;while(!test() && Date.now()<end)await wait(10);assert(test(),'IPC deadline');}
(async()=>{
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'vdrive-local-diag-')),file=path.join(root,'diagnostic-pending.json');
    const log={warn(){}},env=process.env.MGU_VK_SOCKET;let server,c,socket;
    try{
        const offline=new Connection(log,()=>{},{dataDir:root});
        offline.queueFault({code:'UI_ACTION',clientRef:'ui-offline-1',message:'failure password="one two" Authorization: Basic dTpw'});
        const data=fs.readFileSync(file,'utf8');assert(!/one|two|dTpw/.test(data));assert.strictEqual(fs.statSync(file).mode&0o777,0o600);
        const events=[],packets=[];c=new Connection(log,e=>events.push(e),{dataDir:root});assert.strictEqual(c.faults.length,1);
        process.env.MGU_VK_SOCKET=path.join(root,'test.sock');
        server=net.createServer(s=>{socket=s;s.setEncoding('utf8');let pending='';s.on('data',raw=>{
            pending+=raw;let n;while((n=pending.indexOf('\n'))>=0){const message=JSON.parse(pending.slice(0,n));pending=pending.slice(n+1);packets.push(message);}
        });});await new Promise(r=>server.listen(process.env.MGU_VK_SOCKET,r));c.connect();
        await until(()=>packets.some(x=>x.clientRef==='ui-offline-1'));
        assert.strictEqual(JSON.parse(fs.readFileSync(file)).length,1,'keep unsent/unacknowledged faults after UI restart');
        socket.write(JSON.stringify({ev:'diagnostic_update',diagnostic:{ref:'service-1',clientRef:'ui-offline-1',persisted:false}})+'\n');
        await wait(30);assert.strictEqual(c.faults.length,1,'a non-durable service report must not discard the persistent local copy');
        socket.write(JSON.stringify({ev:'diagnostic_update',diagnostic:{ref:'service-1',clientRef:'ui-offline-1',persisted:true}})+'\n');
        await until(()=>c.faults.length===0);assert.deepStrictEqual(JSON.parse(fs.readFileSync(file)),[]);
        c.fault('UI_HANDLER','same error');c.fault('UI_HANDLER','same error');
        assert.strictEqual(events.filter(e=>e.ev==='client_error' && e.code==='UI_HANDLER').length,1);
        socket.destroy();await until(()=>!c.up);clearTimeout(c.timer);c.connect();await until(()=>c.up);
        const before=events.filter(e=>e.ev==='client_error' && e.code==='UI_HANDLER').length;
        c.fault('UI_HANDLER','same error');assert.strictEqual(events.filter(e=>e.ev==='client_error' && e.code==='UI_HANDLER').length,before+1);
        console.log('PASS local fault redaction/persistence, IPC acknowledgement, restart reconciliation and repeated disconnect diagnostics');
    }finally{
        if(c)c.close();if(socket)socket.destroy();if(server)await new Promise(r=>server.close(r));
        if(env===undefined)delete process.env.MGU_VK_SOCKET;else process.env.MGU_VK_SOCKET=env;
        require('child_process').execFileSync('rm',['-rf','--',root]);
    }
})().catch(e=>{console.error(e.stack);process.exitCode=1;});
