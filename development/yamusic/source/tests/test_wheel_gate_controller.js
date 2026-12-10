'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os'),U=require('../service/util'),Gate=require('../service/wheel_gate');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'ym-wheel-lease-')),file=path.join(root,'lease');
const desc={serviceId:31337,instances:{'1':19},fields:{statusRotarySteps:{schema:{t:'Struct',e:[{n:'operationStepsKnurlSteeringWheel',t:'UInt8'}]},event:{id:32775}},statusRotaryPress:{schema:{t:'Struct',e:[{n:'operationPushButtonKnurlSteeringWheel',t:'Enum',w:1,e:{INITSKEINE_BETAETIGUNG:0,RAENDELRAD_GEDRUECKT:1}}]},event:{id:32776}}}};
const wait=ms=>new Promise(r=>setTimeout(r,ms));let gate,loaded=true,owned=false;const p={state:'playing',gen:1,audio:{ownsConnection:async()=>owned}};
(async()=>{
 const b=Gate.encode(desc);assert.strictEqual(b.readUInt16LE(6),31337);assert.strictEqual(b.readUInt16LE(8),19);
 const bad=JSON.parse(JSON.stringify(desc));bad.fields.statusRotarySteps.schema.e.push({t:'UInt8'});assert.throws(()=>Gate.encode(bad));
 gate=new Gate.WheelGate({wheelGateDescription:desc,wheelGateFile:file,wheelGateProbe:async()=>loaded,player:()=>p,emit:()=>{},log:()=>{}});
 await gate.update();assert(gate.available);assert(!fs.existsSync(file));gate.setRenderer(true);await wait(10);assert(!fs.existsSync(file),'HUD readiness alone cannot take the wheel');
 owned=true;await gate.update();assert(fs.readFileSync(file).equals(b));assert.strictEqual(fs.statSync(file).mode&0o777,0o644,'HMI can read the root-owned lease but cannot rewrite it');
 p.state='paused';await gate.update();assert(!fs.existsSync(file));p.state='playing';await gate.update();assert(fs.existsSync(file));
 gate.setRenderer(false);assert(!fs.existsSync(file),'renderer loss releases native wheel immediately');gate.setRenderer(true);await wait(10);
 loaded=false;gate.lastProbe=0;await gate.update();assert(!gate.available);assert(!fs.existsSync(file));
 gate.close();gate=null;console.log('PASS: firmware IDs and schema validation, real audio ownership, HUD readiness, readable bounded lease and fail-open on pause/disconnect');
})().catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>{if(gate)gate.close();U.remove(root);});
