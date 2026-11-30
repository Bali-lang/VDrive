'use strict';
const assert=require('assert'),fs=require('fs'),net=require('net'),http=require('http'),path=require('path'),os=require('os'),cp=require('child_process');
const root=path.resolve(__dirname,'..');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'vk-remote-test-'));
const token='1234567890abcdef1234567890abcdef';
let child,bridge,port,got=[];
function request(method,route,body,auth){
 return new Promise((resolve,reject)=>{
  const text=JSON.stringify(body||{}),req=http.request({host:'127.0.0.1',port:port,path:route,method:method,headers:{'Content-Type':'application/json','Content-Length':Buffer.byteLength(text),...(auth?{Authorization:'Bearer '+auth}:{})}},res=>{
   let text='';res.on('data',b=>text+=b);res.on('end',()=>resolve({status:res.statusCode,text:text,headers:res.headers}));
  });req.on('error',reject);req.end(text);
 });
}
(async()=>{
 const allocator=net.createServer();await new Promise(r=>allocator.listen(0,'127.0.0.1',r));port=allocator.address().port;await new Promise(r=>allocator.close(r));
 const socket=path.join(tmp,'remote.sock');
 bridge=net.createServer(c=>{let buffer='';c.setEncoding('utf8');c.on('data',data=>{buffer+=data;let at;while((at=buffer.indexOf('\n'))>=0){const m=JSON.parse(buffer.slice(0,at));buffer=buffer.slice(at+1);got.push(m);c.write(JSON.stringify({rid:m.rid,ok:true,status:{state:'idle'}})+'\n');}});});
 await new Promise(r=>bridge.listen(socket,r));
 child=cp.spawn(process.execPath,[path.join(root,'service/remote.js'),'serve'],{stdio:['pipe','pipe','pipe']});
 child.stderr.on('data',data=>process.stderr.write(data));
 await new Promise((resolve,reject)=>{
  const timer=setTimeout(()=>reject(new Error('Phone server did not start')),10000);
  child.stdout.on('data',part=>{if(part.toString().includes('"127.0.0.1"')){clearTimeout(timer);resolve();}});
  child.stdin.write(JSON.stringify({token:token,port:port,sock:socket,page:path.join(root,'service/remote.html'),strings:path.join(root,'service/remote-strings.json'),lang:'ru'})+'\n');
 });
 let r=await request('GET','/',null);assert.strictEqual(r.status,200);assert(r.headers['content-security-policy'].includes('sha256-'));assert(!r.text.includes('id="token"'));
 r=await request('POST','/api/send',{text:'BMW'});assert.strictEqual(r.status,401);
 r=await request('POST','/api/send',{text:'BMW'},'bad');assert.strictEqual(r.status,401);
 r=await request('POST','/api/send',{text:'Название ролика https://vkvideo.ru/video-123_456'},token);assert.strictEqual(r.status,200);
 assert.strictEqual(got.filter(x=>x.cmd==='search').pop().q,'https://vkvideo.ru/video-123_456');
 r=await request('POST','/api/send',{text:'https://vkvideo.ru.evil.test/video-123_456'},token);assert.strictEqual(r.status,400);
 r=await request('POST','/api/account',{token:'never-send-real-tokens'},token);assert.strictEqual(r.status,404);
 assert(!got.some(x=>x.cmd==='vk_account'));
 console.log('PASS: phone capability, VK share links, foreign URL rejection, no credential endpoint, CSP');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{if(child)child.kill();if(bridge)bridge.close();setTimeout(()=>fs.rmSync(tmp,{recursive:true,force:true}),100);});
