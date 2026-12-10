'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const report=require('../service/playback_report'),U=require('../service/util');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'yadrive-report-'));
try{
 const base=path.join(dir,'cgroup'),flat=path.join(base,'nodejs.slice'),nested=path.join(base,'oap.slice/nodejs.slice');
 U.mkdir(flat);U.mkdir(nested);
 function values(root,n){for(const [file,value] of [['memory.usage_in_bytes',n],['memory.limit_in_bytes',1048576000],['memory.failcnt',0]])fs.writeFileSync(path.join(root,file),String(value)+'\n');}
 values(flat,11);values(nested,22);
 const options={root:dir,oapRoot:dir,procRoot:dir,cgroupBase:base};
 assert.strictEqual(report.collect(options).memory['memory.usage_in_bytes'],22,'actual BMW hierarchy is preferred');
 U.remove(nested);assert.strictEqual(report.collect(options).memory['memory.usage_in_bytes'],11,'older flat hierarchy remains supported');
 assert.strictEqual(report.collect(Object.assign({},options,{cgroupRoot:flat})).memory['memory.failcnt'],0);
 console.log('PASS: read-only playback report captures the actual BMW app pool, preserves flat firmware fallback and explicit root');
}finally{U.remove(dir);}
