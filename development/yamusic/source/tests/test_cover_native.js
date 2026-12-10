'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const Record=require('../kit/runtime/record'),Canvas=require('../kit/runtime/canvas').Canvas,RenderClient=require('../kit/runtime/renderd').RenderClient;
const View=require('../apps/maga_yamusic/view');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'yamusic-native-cover-'));
const rgba=Buffer.alloc(240*240*4);for(let i=0;i<rgba.length;i+=4){rgba[i]=20;rgba[i+1]=180;rgba[i+2]=60;rgba[i+3]=255;}
Record.setImage(8,240,240,rgba);
const item={id:'1',title:'Тест',artist:'Демо',cover:'fixture'};
const state={mode:'player',phase:0,transition:1,account:{connected:true},player:{state:'playing',item:item,elapsed:100,total:200000,count:1,index:0},covers:{fixture:{pid:8,data:rgba}},focus:'',nativeImages:true};
const actions=new Proxy({},{get:()=>()=>{}});
function draw(native){
 const r=new Record.Recorder(1600,520),pictures=[],images=[];state.nativeImages=native;
 for(const name of ['picture','image']){const original=r[name];r[name]=function(){const at=this.words().length;const result=original.apply(this,arguments);(name==='picture'?pictures:images).push(this.words().slice(at));return result;};}
 View.draw(r,state,actions);return {r:r,pictures:pictures,images:images};
}
try{
 const native=draw(true);assert(native.pictures.length>0);assert.strictEqual(native.images.length,0,'native must not emit the upstream op18 layout');
 const op=native.pictures[0],f=new Float32Array(op.buffer,op.byteOffset,op.length);
 assert.strictEqual(op[0],18);assert.strictEqual(op[6],8);assert(f[1]>=0&&f[2]>=0);assert(f[3]>0&&f[4]>0&&f[5]>0);
 const file=path.join(root,'native-wire.bin'),client=new RenderClient('yamusic_fixture',{info:()=>{},warn:()=>{}},{file:file,native:true});
 client.connect();client.place({x:0,y:0,w:1600,h:520,scale:1,ox:0,oy:0});assert(client.frame(native.r));client.close();
 const wire=fs.readFileSync(file);let at=0,picture;
 while(at+8<=wire.length){const type=wire.readUInt32LE(at),size=wire.readUInt32LE(at+4),payload=wire.slice(at+8,at+8+size);if(type===10&&payload.readUInt32LE(0)===8)picture=payload;at+=8+size;}
 assert(picture,'actual native transport uploads the referenced picture');assert.strictEqual(picture.readUInt32LE(4),240);assert.strictEqual(picture.readUInt32LE(8),240);assert(picture.slice(12).equals(rgba));
 const soft=draw(false);assert(soft.images.length>0);assert.strictEqual(soft.pictures.length,0);
 const cv=new Canvas(1600,520);Record.play(soft.r.words(),cv);const p=(Math.floor(f[2]+f[4]/2)*1600+Math.floor(f[1]+f[3]/2))*4;assert.deepStrictEqual(Array.from(cv.d.slice(p,p+4)),[20,180,60,255],'software fallback really draws the cover at the native image position');
 const Display=require('../kit/runtime/display').Display,frames=[];
 const display={gpu:{frame:r=>frames.push(r)},_keep:()=>{},_stats:()=>{}};
 const fixed=new Record.Recorder(1600,520);fixed.picture(8,100,100,240,240,12);
 Display.prototype._send.call(display,'view',fixed,()=>{},false);Display.prototype._send.call(display,'view',fixed,()=>{},false);assert.strictEqual(frames.length,1,'identical texture and commands coalesce');
 Record.setImage(8,240,240,Buffer.alloc(230400,91));Display.prototype._send.call(display,'view',fixed,()=>{},false);assert.strictEqual(frames.length,2,'new pixels for a reused ID upload immediately without waiting for keepalive');
 console.log('PASS: actual native GPU op18 and picture upload match; software fallback draws the same cover');
}finally{for(const name of fs.readdirSync(root))fs.unlinkSync(path.join(root,name));fs.rmdirSync(root);}
