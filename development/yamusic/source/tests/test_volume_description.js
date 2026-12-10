'use strict';
// Reproduce a usable MainApp routing descriptor which omits volume events.
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const Route=require('../service/am_route').Route,Observer=require('../service/volume_pause').Observer,U=require('../service/util');
const CC='org.genivi.am.commandinterface.CommandControl',root=fs.mkdtempSync(path.join(os.tmpdir(),'ym-volume-description-'));
fs.mkdirSync(path.join(root,'gen'));fs.mkdirSync(path.join(root,'state'));
const partial={serviceId:42,version:{major:1,minor:0},instances:{1:1},methods:{getListMainSources:{id:1},getListMainSinks:{id:2},disconnect:{id:77}},fields:{listOfMainConnections:{getter:{id:9}}},eventGroups:{fields:{32769:[3]}}};
const event={id:33001,schema:{t:'Struct',e:[{n:'sinkID',t:'UInt16'},{n:'volume',t:'Int16'}]}};
const complete=Object.assign({},partial,{methods:{getListMainSources:{id:88}},events:{volumeChanged:event},eventGroups:{events:{33001:[7]}}});
const generated=path.join(root,'oapgen.js');fs.writeFileSync(generated,"exports.load=()=>({generate:db=>db.descriptors});\n");
const config=path.join(root,'gen',CC.replace(/\./g,'_')+'.json'),catalog=path.join(root,'catalog.json');
function write(data,full){fs.writeFileSync(config,JSON.stringify(data));fs.writeFileSync(catalog,JSON.stringify({interfaces:{[CC]:{}},descriptors:{[CC]:full}}));}
function route(){return new Route({stateDir:path.join(root,'state'),srcGen:path.join(root,'gen'),catalog,oapgen:generated,log:()=>{}});}
(async()=>{
    write(partial,complete);const result=(await route().descriptions())[CC];
    assert.deepStrictEqual(result.methods,partial.methods,'working playback methods must not be replaced by newly generated IDs');
    assert.deepStrictEqual(result.events.volumeChanged,event,'missing volume event was not supplied from the local vehicle catalogue');
    assert.deepStrictEqual(result.eventGroups.events['33001'],[7]);assert.deepStrictEqual(result.eventGroups.fields,partial.eventGroups.fields);
    const handlers={},published=[],audio={manager:{sink:1024,ccDescription:result,cc:{subscribe:async s=>{handlers[s.name]=s.onReceive;},callMethod:async()=>[{sinkID:1024,name:'MediaSink_Front',volume:12,muteState:'MS_UNMUTED'}]}},h:{volume:v=>published.push(v)},opts:{log:()=>{}}};
    const watch=new Observer(audio);await watch.start();assert(handlers.volumeChanged,'completed descriptor must actually arm the Observer');
    handlers.volumeChanged({sinkID:1024,volume:0});assert.strictEqual(published[published.length-1].silent,true);assert.strictEqual(published[published.length-1].maximum,62);watch.close();
    write(partial,Object.assign({},complete,{serviceId:99}));assert(!((await route().descriptions())[CC].events||{}).volumeChanged,'another service descriptor cannot be merged');
    fs.unlinkSync(catalog);assert.deepStrictEqual((await route().descriptions())[CC],partial,'missing optional catalogue must not break playback');
    write(Object.assign({},partial,{events:{volumeChanged:event}}),{});assert.deepStrictEqual((await route().descriptions())[CC].events.volumeChanged,event);
    U.remove(root);console.log('PASS: incomplete MainApp descriptor -> vehicle catalogue volume schema/groups -> actual Observer zero event; routing IDs, service mismatch and missing-catalog fallback retained');
})().catch(error=>{console.error(error.stack);U.remove(root);process.exitCode=1;});
