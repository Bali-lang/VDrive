'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const lease=require('../../service/audio_lease'),ident=require('../../service/audio_identity');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vidrive-full-audio-'));
const marker='VK-Ride-'+'19'.repeat(16);
function box(tag,data){
    const header=Buffer.alloc(8);header.writeUInt32BE(8+data.length,0);header.write(tag,4,4,'ascii');
    return Buffer.concat([header,data]);
}
try{
    const dir=path.join(root,'vod-seek-ABC123');fs.mkdirSync(dir);
    const file=path.join(dir,'audio.m4a');
    const description=box('desc',box('data',Buffer.concat([Buffer.alloc(8),Buffer.from(marker)])));
    const udta=box('udta',box('meta',Buffer.concat([Buffer.alloc(4),box('ilst',description)])));
    const data=Buffer.concat([box('ftyp',Buffer.from('M4A     ')),
        box('moov',Buffer.concat([box('free',Buffer.alloc(700000)),udta])),box('mdat',Buffer.alloc(700000))]);
    assert(!data.slice(0,262144).includes(marker));assert(!data.slice(-262144).includes(marker));
    fs.writeFileSync(file,data);
    const opts={cacheDir:root,pinAudioHead:true};
    const pin=lease.pin(opts,file);
    assert.notStrictEqual(pin,file);assert.strictEqual(path.dirname(pin),path.join(root,'.native-vk'));
    assert.strictEqual(fs.statSync(pin).ino,fs.statSync(file).ino);
    fs.unlinkSync(file);
    assert(fs.existsSync(pin));assert.strictEqual(fs.statSync(pin).nlink,1);
    const fd=fs.openSync(pin,'r');
    try{assert.strictEqual(ident.controlMarker(fd,fs.fstatSync(fd).size),marker);}finally{fs.closeSync(fd);}
    assert.strictEqual(lease.pin(opts,pin),pin);
    lease.unpin(opts,pin);assert(!fs.existsSync(pin));
    console.log('PASS full AAC survives cache removal; deep moov marker and released pin cleanup');
}catch(e){console.error(e);process.exitCode=1;}
require('child_process').execFileSync('python3',['-c','import shutil,sys;shutil.rmtree(sys.argv[1])',root]);
