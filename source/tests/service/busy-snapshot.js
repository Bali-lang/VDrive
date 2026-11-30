'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const {Audio,VERSION}=require('../../service/player_core');
async function run(){
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),'vk-busy-')),file=path.join(dir,'audio-last-busy.json');
    const secret='private-value-must-never-be-written';
    let rows=[{mainConnectionID:71,sourceID:1046,sinkID:1024,connectionState:4,description:secret},
        {mainConnectionID:secret,sourceID:1,sinkID:9,connectionState:secret}];
    let reply={amError:'E_ALREADY_EXISTS',mainConnectionID:71,extra:secret};
    const opts={stateDir:dir,log:()=>{},audioRetirements:new Map([[71,{file:secret}]])};
    const a=new Audio(opts,{});
    a.cc={getValue:async()=>rows,isAvailable:async()=>true,callMethod:async()=>reply};
    a.mp={};
    async function refused(expected){
        try{await a.play(secret);}catch(e){assert(e.unownedRoute);assert.strictEqual(e.message,expected);return;}
        assert.fail('unexpected success');
    }
    try{
        await refused('Аудиомаршрут BMW ещё занят');
        const saved=JSON.parse(fs.readFileSync(file));
        assert.deepStrictEqual(saved.routes,[{id:71,source:1046,sink:1024,state:4},{id:null,source:1,sink:9,state:null}]);
        assert.deepStrictEqual(saved.retiringIDs,[71]);
        assert.strictEqual(saved.serviceVersion,VERSION);assert.strictEqual(saved.reason,'busy');
        assert.strictEqual(saved.lastConnect,'E_ALREADY_EXISTS');assert(Number.isFinite(Date.parse(saved.at)));
        assert(!JSON.stringify(saved).includes(secret));
        assert.strictEqual(fs.statSync(file).mode & 0o777,0o600);
        rows=[];await refused('MGU не предоставила собственное аудиоподключение');
        assert.strictEqual(JSON.parse(fs.readFileSync(file)).reason,'already-exists');
        reply={amError:'E_OK',mainConnectionID:secret};
        await refused('MGU не предоставила собственное аудиоподключение');
        assert.strictEqual(JSON.parse(fs.readFileSync(file)).reason,'missing-id');
        assert.deepStrictEqual(fs.readdirSync(dir),['audio-last-busy.json']);
        opts.stateDir=file;
        await refused('MGU не предоставила собственное аудиоподключение');
        console.log('PASS busy/collision/missing ID snapshots, privacy, mode 0600, overwrite, original error on unwritable path');
    }finally{if(fs.existsSync(file))fs.unlinkSync(file);fs.rmdirSync(dir);}
}
run().catch(e=>{console.error(e);process.exitCode=1;});
