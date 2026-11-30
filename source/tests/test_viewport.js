'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const create=require('../service/daemon').create;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vk-viewport-'));
function remove(file){if(fs.lstatSync(file).isDirectory()){fs.readdirSync(file).forEach(n=>remove(path.join(file,n)));fs.rmdirSync(file);}else fs.unlinkSync(file);}
try{
    const d=create({root,wireguardInstalled:false,backend:()=>Promise.resolve([]),player:{noSetuid:true,log:()=>{}}});
    const starts=[];let kills=0,audio=0;
    d.cur={id:'VIEWPORT001',dir:root,rect:'1280x720',fill:false};d.child={};d.paused=true;d.elapsed=123000;
    d.killYtdec=()=>{kills++;d.child=null;};d.spawnYtdec=ms=>{starts.push({ms,rect:d.cur.rect,fill:d.cur.fill});d.child={};};
    d.audio.release=()=>{audio++;return Promise.resolve();};d.spawnJob=()=>{throw new Error('viewport must never refetch');};
    d.onLine('{"cmd":"fill","on":true,"rect":"1280x516"}');
    assert.deepStrictEqual(starts,[{ms:123000,rect:'1280x516',fill:true}]);
    d.onLine('{"cmd":"fill","on":true,"rect":"1280x516"}');assert.strictEqual(kills,1,'unchanged viewport does not restart decoding');
    d.onLine('{"cmd":"fill","on":true,"rect":"1280x502"}');assert.strictEqual(starts.length,2,'aspect change also applies while fill stays enabled');
    for(const rect of ['1x2','9999x640','1281x516','1280x515','1280x0','../../file']) d.setFill(true,rect);
    assert.strictEqual(starts.length,2);assert.strictEqual(d.cur.rect,'1280x502');
    d.setFill(false);assert.strictEqual(starts.length,3);assert.strictEqual(d.cur.fill,false);
    assert.strictEqual(audio,0,'only the video decoder is restarted');
    assert(starts.every(s=>s.ms===123000),'paused position is preserved');
    console.log('PASS: bounded even decoder viewport, existing fill command, aspect changes, duplicate suppression, paused position, no audio restart or new download');
}finally{remove(root);}
