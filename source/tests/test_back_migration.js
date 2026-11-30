'use strict';
// Exercise the real Store installer against its fake root, never the host /etc.
const assert=require('assert'),fs=require('fs'),path=require('path'),vm=require('vm'),cp=require('child_process');
const createRequire=require('module').createRequire;
const store=process.env.MGU_STORE;
if(!store) throw new Error('MGU_STORE is required');
const root=path.resolve(__dirname,'..'),file=path.join(store,'deploy/test/run.js');
const source=fs.readFileSync(file,'utf8'),end=source.indexOf('/* A flat OAP app package');
assert(end>0,'the Store fake-root fixture boundary must be recognizable');
const moduleFixture={exports:{}};
vm.runInNewContext(source.slice(0,end)+'\nmodule.exports={fakeRoot,T,write};',{
    require:createRequire(file),module:moduleFixture,__dirname:path.dirname(file),__filename:file,
    process:process,console:console,Buffer:Buffer
},{filename:file});
const fixture=moduleFixture.exports,write=fixture.write;
let previous=process.env.VKRIDE_PREVIOUS_BACK_ARTIFACT || path.join(root,'dist/maga-vkvideo-back@0.3.6.tgz');
const next=path.join(root,'dist/maga-vkvideo-back@0.3.7.tgz');
if(!fs.existsSync(previous)) {
    // A source checkout need not keep an old executable. Its filesystem
    // declarations are enough to test retirement with inert fixture files.
    const src=path.join(fixture.T,'legacy-source'),out=path.join(fixture.T,'legacy-artifact');
    write(path.join(src,'component.json'),JSON.stringify({id:'maga-vkvideo-back',kind:'tool',version:'0.3.6',
        files:[{path:'vkride-back.so',mode:'0644'}],
        units:[{name:'maga-vkvideo-back-check.service',from:'systemd/maga-vkvideo-back-check.service'}],
        dropins:[{unit:'hmi.service',name:'zzzz-vkvideo-back.conf',from:'dropins/hmi.service.d/zzzz-vkvideo-back.conf'}],enable:[],restart:[],recmgr:[]}));
    write(path.join(src,'vkride-back.so'),'inert migration fixture; not a loadable library');
    write(path.join(src,'systemd/maga-vkvideo-back-check.service'),'[Service]\nExecStart=/bin/true\n');
    write(path.join(src,'dropins/hmi.service.d/zzzz-vkvideo-back.conf'),'[Service]\nEnvironmentFile=-/run/maga-vkvideo-back.env\n');
    const built=cp.spawnSync(process.execPath,[path.join(store,'deploy/hu'),'artifact',src,'--out',out],{encoding:'utf8'});
    assert.strictEqual(built.status,0,built.stdout+built.stderr);
    previous=path.join(out,'maga-vkvideo-back@0.3.6.tgz');
}
assert(fs.existsSync(next),'build 0.3.7 first');
function install(r,artifact) {
    const result=r.run(['install','--artifact',artifact,'--yes']);
    assert.strictEqual(result.status,0,result.out);return result;
}
function legacy(listed) {
    const r=fixture.fakeRoot({recmgr:listed ? ['maga-vkvideo-back-check'] : [],active:'maga-vkvideo-back-check.service'});
    install(r,previous);
    write(r.p('run/maga-vkvideo-d/back.lease'),'old lease');
    write(r.p('run/maga-vkvideo-d/back.sock'),'old socket');
    write(r.p('run/maga-vkvideo-back.env'),'LD_PRELOAD="old hook"\n');
    write(r.p('var/opt/maga-vkvideo-d/state/back-button.json'),'{"offset":6}');
    write(r.p('var/opt/maga-vkvideo-d/state/vk-account.json'),'retained account fixture');
    write(r.p('etc/systemd/system/hmi.service.d/zz-mgu-inputgate.conf'),'other tool unchanged');
    write(r.p('run/inputgate.env'),'LD_PRELOAD="/lib/other.so /var/opt/mgu-inputgate/current/inputgate.so"\n');
    write(r.p('proc/501/comm'),'HmiMain3D\n');
    write(r.p('proc/501/maps'),'mapped /var/opt/maga-vkvideo-back/versions/0.3.6/vkride-back.so\n');
    return r;
}
try {
    for(const listed of [true,false]) {
        const r=legacy(listed);
        const oldFile=path.join(r.tool('maga-vkvideo-back'),'versions/0.3.6/vkride-back.so');
        const original=fs.readFileSync(oldFile);
        const result=install(r,next);
        for(const relative of ['etc/systemd/system/hmi.service.d/zzzz-vkvideo-back.conf',
            'etc/systemd/system/maga-vkvideo-back-check.service','run/maga-vkvideo-d/back.lease',
            'run/maga-vkvideo-d/back.sock','run/maga-vkvideo-back.env',
            'var/opt/maga-vkvideo-d/state/back-button.json'])
            assert(!fs.existsSync(r.p(relative)),'old installation must release '+relative);
        assert(!fs.existsSync(path.join(r.tool('maga-vkvideo-back'),'current/vkride-back.so')));
        assert(fs.readFileSync(oldFile).equals(original),'never overwrite a potentially mapped old library');
        assert.strictEqual(fs.readFileSync(r.p('etc/systemd/system/hmi.service.d/zz-mgu-inputgate.conf'),'utf8'),'other tool unchanged');
        assert(fs.readFileSync(r.p('run/inputgate.env'),'utf8').includes('inputgate.so'));
        assert.strictEqual(fs.readFileSync(r.p('var/opt/maga-vkvideo-d/state/vk-account.json'),'utf8'),'retained account fixture');
        assert(result.out.includes('next natural MGU start'),'mapped old code is reported without a forced restart');
        assert(!r.systemctlCalls().some(x=>/^(?:start|stop|restart|kill|try-restart) hmi(?:\.service)?(?:\s|$)/.test(x)));
        if(listed) assert(r.systemctlCalls().includes('stop maga-vkvideo-back-check.service'));
        install(r,next);
    }
    const fresh=fixture.fakeRoot();install(fresh,next);install(fresh,next);
    const failed=legacy(true);
    const cfg=failed.p('var/opt/maga-vkvideo-d/state/back-button.json');
    fs.unlinkSync(cfg);fs.mkdirSync(cfg);
    const broken=failed.run(['install','--artifact',next,'--yes']);
    assert.notStrictEqual(broken.status,0,'a cleanup error cannot be reported as success');
    assert.strictEqual(fs.readlinkSync(path.join(failed.tool('maga-vkvideo-back'),'current')),'versions/0.3.6');
    assert(fs.existsSync(failed.p('etc/systemd/system/hmi.service.d/zzzz-vkvideo-back.conf')),'the Store performs its normal rollback');
    assert.strictEqual(fs.readFileSync(failed.p('var/opt/maga-vkvideo-d/state/vk-account.json'),'utf8'),'retained account fixture');
    console.log('PASS: real Store 0.3.6 → 0.3.7 upgrade, deferred checker, fresh/repeated install and failed-cleanup rollback; HMI, inputgate and account preserved');
} finally { fs.rmSync(fixture.T,{recursive:true,force:true}); }
