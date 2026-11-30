"use strict";
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const EventEmitter=require('events'),PassThrough=require('stream').PassThrough;
const create=require(process.env.VDRIVE_TEST_DAEMON || '../service/daemon').create;
const wait=()=>new Promise(r=>setTimeout(r,5));
async function scenario(stderr,code,signal,expected,producerError){
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'vdrive-live-worker-'));
 const d=create({root,wireguardInstalled:false,player:{noSetuid:true,log:()=>{}},
  backend:async()=>({items:[{vk_id:'10_1',title:'Live',is_live:true,playable:true}]})});
 fs.mkdirSync(d.opts.cacheDir);let child,opens=0;const events=[];
 d.emit=e=>events.push(e);d.client={write:()=>true,destroy:()=>{}};
 d.audio.init=async()=>{opens++;throw Error('producer failure must not dispatch native open');};
 d.spawnFetchUid=()=>{
  child=new EventEmitter();child.stdout=new PassThrough();child.stderr=new PassThrough();child.exitCode=null;
  child.kill=()=>{child.signalCode='SIGTERM';setImmediate(()=>child.emit('close',null,'SIGTERM'));};return child;
 };
 try{
  await d.onLine('{"cmd":"feed","which":"live"}');const id=events.find(e=>e.ev==='feed').items[0].id;
  await d.onLine(JSON.stringify({cmd:'play',id,quality:360}));
  if(producerError)child.stdout.write(JSON.stringify(Object.assign({ev:'error'},producerError))+'\n');
  if(stderr)child.stderr.write(stderr);child.exitCode=code;child.signalCode=signal;
  child.emit('close',code,signal);
  for(let n=0;n<200 && !events.some(e=>e.ev==='error');n++)await wait();
  const error=events.find(e=>e.ev==='error');assert(error);assert.strictEqual(error.msg.replace(/^\[[A-Z_]+\]\s*/,''),expected);assert.strictEqual(opens,0);
  const record=d.diagnostics.events.find(e=>e.kind==='stage' && /live fetch exit/.test(e.data.text));assert(record);
  assert(record.data.text.includes('code='+code));assert(record.data.text.includes('signal='+signal));
  assert(!/secret-signature|https?:\/\//.test(record.data.text));
  if(producerError){
   const cause=d.diagnostics.events.find(e=>e.kind==='stage' && /live fetch cause/.test(e.data.text));
   assert(cause);assert(cause.data.text.includes(producerError.exception));
   assert(!/secret-signature|https?:\/\//.test(cause.data.text));
   if(producerError.http)assert(cause.data.text.includes('"http":'+producerError.http));
  }
 }finally{await d.close();d.rmTree(root);}
}
(async()=>{
 await scenario('В потоке VK пропущен сегмент',1,null,'В потоке VK пропущен сегмент');
 await scenario('Не удалось подготовить дорожки эфира VK',1,null,'Не удалось подготовить дорожки эфира VK');
 await scenario('В варианте VK не найдены совместные дорожки H.264 и AAC',1,null,'В варианте VK не найдены совместные дорожки H.264 и AAC');
 await scenario('',null,'SIGKILL','Загрузка эфира VK прервалась (SIGKILL)');
 await scenario('https://cdn.example.test/live?token=secret-signature',1,null,'Загрузка эфира VK прервалась (код 1)');
 await scenario('Не удалось загрузить прямой эфир VK',1,null,'Сервер эфира VK вернул HTTP 403',
  {exception:'HTTPError',http:403,message:'Сервер эфира VK вернул HTTP 403',trace:[{file:'https://cdn.test/secret-signature',function:'_read_resource',line:55}]});
 await scenario('Не удалось загрузить прямой эфир VK',1,null,'Сетевая ошибка эфира VK - TimeoutError',
  {exception:'URLError',reason:'TimeoutError',message:'Сетевая ошибка эфира VK - TimeoutError'});
 console.log('PASS live worker errors: preserved VK/HLS cause, exit/signal trace, URL redaction, no native open');
})().catch(e=>{console.error(e.stack||e);process.exitCode=1;});
