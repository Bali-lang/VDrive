'use strict';
const assert=require('assert'), fs=require('fs'), path=require('path'), Module=require('module');
const file=require.resolve('../../service/idle_route'), mod=new Module(file,module);
mod.filename=file; mod.paths=module.paths;
const device='/run/smartx/smartx_MediaSink_AudioOut_Front_CF_48_COMBINED_STEREO_MULTICHANNEL_p.lock';
const lock={size:4,ino:67372,dev:18,isFile:()=>true};
let handles, targetStat;
const proc={
    readdirSync:p=>p==='/proc'?['792']:handles.map((_,i)=>String(i)),
    readFileSync:()=>'mediaengine',
    statSync:p=>handles[Number(path.basename(p))].stat,
    readlinkSync:p=>handles[Number(path.basename(p))].name,
    lstatSync:p=>{assert.strictEqual(p,device);return targetStat;}
};
const load=mod.require.bind(mod);
mod.require=id=>id==='fs'?proc:load(id);
mod._compile(fs.readFileSync(file,'utf8')+'\nmodule.exports=quiescent;',file);
function quiet(entries, actual){
    handles=entries;targetStat=actual || lock;
    return mod.exports();
}
assert(quiet([{name:device,stat:lock}]));
assert(!quiet([{name:device,stat:lock},{name:'/var/opt/another/cache/audio.m4a',stat:lock}]));
assert(!quiet([{name:device,stat:lock}],Object.assign({},lock,{ino:7})));
assert(!quiet([{name:device,stat:Object.assign({},lock,{size:4000})}]));
assert(!quiet([{name:device+' (deleted)',stat:lock}]));
console.log('PASS exact native SmartX lock, changed inode, wrong length and foreign media');
