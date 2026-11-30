'use strict';
const assert = require('assert'), fs = require('fs'), net = require('net');
const path = require('path'), os = require('os');
const root = fs.mkdtempSync(path.join(os.tmpdir(),'vk-session-'));
const base = process.argv[2] ? path.resolve(process.argv[2]) : path.resolve(__dirname,'../..');
const wait = ms => new Promise(r=>setTimeout(r,ms));
const calls=[], oldRuns=[];
async function until(test) {
    const end=Date.now()+2000;
    while (!test() && Date.now()<end) await wait(3);
    assert(test(),'timed out');
}
function remove(dir) {
    fs.readdirSync(dir).forEach(n=>{
        const f=path.join(dir,n);
        if(fs.lstatSync(f).isDirectory()) remove(f); else fs.unlinkSync(f);
    }); fs.rmdirSync(dir);
}
const daemon = require(path.join(base,'service/daemon')).create({root:root,player:{noSetuid:true,log:()=>{}},
    wireguardInstalled:false,backend:(method,args)=>new Promise((resolve,reject)=>calls.push({method,resolve,reject}))});
const route=daemon.onLine.bind(daemon);
daemon.onLine = line => {
    const result=route(line); if(calls.length<=2 && result) oldRuns.push(result);
    return result;
};
const server=net.createServer(socket=>daemon.onClient(socket)), sock=path.join(root,'ctl');
async function client() {
    const socket = net.connect(sock), events=[];
    socket.setEncoding('utf8');
    let buf='';socket.on('data',part=>{
        buf+=part; let end;
        while((end=buf.indexOf('\n'))>=0) {events.push(JSON.parse(buf.slice(0,end)));buf=buf.slice(end+1);}
    });
    await new Promise(resolve=>socket.once('connect',resolve));
    return {socket,events,send:m=>socket.write(JSON.stringify(m)+'\n')};
}
async function check() {
    await new Promise(resolve=>server.listen(sock,resolve));
    const a=await client();
    a.send({cmd:'feed',which:'home',requestId:1});
    a.send({cmd:'search',q:'из другого сеанса',requestId:2});
    await until(()=>calls.length===2); const pending=oldRuns.slice();
    const b=await client(); b.send({cmd:'feed',which:'home',requestId:1});
    await until(()=>calls.length===3);
    calls[0].resolve({items:[{vk_id:'1_1',title:'old'}]});calls[1].reject(new Error('old error'));
    await Promise.all(pending);
    calls[2].resolve({items:[{vk_id:'1_2',title:'new'}]});
    await until(()=>b.events.some(e=>e.ev==='feed'));
    const replies=b.events.filter(e=>e.ev==='results'||e.ev==='feed');
    assert.strictEqual(replies.length,1);
    assert.strictEqual(replies[0].requestId,1);assert.strictEqual(replies[0].items[0].title,'new');
    const id=replies[0].items[0].id, other='AAAAAAAAAAA';
    let observed;
    daemon.play=async (id,rect,fill,at,quality,skip,restore,items,index)=>{observed={items,index};};
    b.send({cmd:'play',id:id,items:[id,other,id],index:2,queue:[other,id]});
    await until(()=>observed);
    assert.deepStrictEqual(observed,{items:[id,other,id],index:2});
    console.log('new items and duplicate index kept when a legacy queue is also present');
    console.log('replacement socket with reused requestId 1: only its own home response arrived; detached search error discarded');
}
check().then(()=>process.exit(0),e=>{console.error(e.stack);process.exit(1);});
process.on('exit',()=>remove(root));
