'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),cp=require('child_process');
const Canvas=require('../kit/runtime/canvas').Canvas;
const worker=path.join(__dirname,'../service/image_worker.js');
const canvas=new Canvas(40,30);canvas.clear('#1fa06e');const png=canvas.png(6);
function decode(bytes){return cp.spawnSync(process.execPath,[worker],{input:bytes.toString('base64'),maxBuffer:1024*1024});}
const good=decode(png);assert.strictEqual(good.status,0,good.stderr.toString());assert.strictEqual(good.stdout.length,230400);
assert.deepStrictEqual(Array.from(good.stdout.slice(0,4)),[31,160,110,255]);
// Keep IDAT intact but shrink IHDR to one pixel, with a matching CRC.
const oversized=Buffer.from(png);
oversized.writeUInt32BE(1,16);oversized.writeUInt32BE(1,20);
let crc=0xffffffff;
for(const byte of oversized.slice(12,29)){
 crc^=byte;for(let bit=0;bit<8;bit++)crc=crc&1?0xedb88320^(crc>>>1):crc>>>1;
}
oversized.writeUInt32BE((crc^0xffffffff)>>>0,29);
const tooLarge=decode(oversized);assert.notStrictEqual(tooLarge.status,0);assert(tooLarge.stderr.toString().includes('PNG pixel length'));
const bad=Buffer.from(png);bad[bad.length-1]^=1;const broken=decode(bad);assert.notStrictEqual(broken.status,0);assert(broken.stderr.toString().includes('PNG CRC'));assert.strictEqual(broken.stdout.length,0);
const html=decode(Buffer.from('<html>not image</html>'));assert.notStrictEqual(html.status,0);assert(html.stderr.toString().includes('expected JPEG/PNG'));
const ffmpeg=process.env.FFMPEG||'/tmp/vkvideo-dev/ffmpeg';
if(fs.existsSync(ffmpeg)){
 const jpg=cp.execFileSync(ffmpeg,['-hide_banner','-nostdin','-v','error','-f','lavfi','-i','color=c=0x1fa06e:s=40x30','-frames:v','1','-f','image2pipe','-c:v','mjpeg','-']);
 const jpeg=decode(jpg);assert.strictEqual(jpeg.status,0,jpeg.stderr.toString());assert.strictEqual(jpeg.stdout.length,230400);
}
console.log('PASS: actual isolated JPEG/PNG worker, RGBA output, CRC rejection and diagnostic errors');
