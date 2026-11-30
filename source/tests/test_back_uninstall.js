'use strict';
const assert=require('assert'),fs=require('fs'),path=require('path'),vm=require('vm');
const store=process.env.MGU_STORE;
if(!store)throw new Error('MGU_STORE is required');
const root=path.resolve(__dirname,'..'),file=path.join(store,'deploy/test/run.js');
const text=fs.readFileSync(file,'utf8'),end=text.indexOf('/* A flat OAP app package');
assert(end>0);
const mod={exports:{}};
vm.runInNewContext(text.slice(0,end)+'\nmodule.exports={fakeRoot,T,write};',{
    require:require('module').createRequire(file),module:mod,__dirname:path.dirname(file),__filename:file,
    process:process,console:console,Buffer:Buffer
});
const fixture=mod.exports;
try{
    for(const version of ['0.3.6','0.3.7']){
        const r=fixture.fakeRoot({recmgr:['maga-vkvideo-back-check'],active:'maga-vkvideo-back-check.service'});
        const installed=r.run(['install','--artifact',path.join(root,'dist/maga-vkvideo-back@'+version+'.tgz'),'--yes']);
        assert.strictEqual(installed.status,0,installed.out);
        const origins=r.p('var/opt/mgu-updater/state/origins.json');
        fixture.write(origins,JSON.stringify({stock_app:{source:'usb:vkvideo',requires:{'maga-vkvideo-back':'0.3.7'}}}));
        const blocked=r.run(['uninstall','maga-vkvideo-back','--yes']);
        assert.strictEqual(blocked.status,2,blocked.out);
        assert(blocked.out.includes('required by stock_app'));
        const catalog=JSON.parse(fs.readFileSync(path.join(root,'dist/usb/mgu-repo/vkvideo/catalog.json')));
        const app=catalog.components.find(c=>c.id==='maga_vkvideo');
        assert.strictEqual(app.version,JSON.parse(fs.readFileSync(path.join(root,'apps/maga_vkvideo/app.json'))).version);
        assert(!Object.prototype.hasOwnProperty.call(app.requires,'maga-vkvideo-back'));
        // The real updater replaces this record after installing a new version.
        fixture.write(origins,JSON.stringify({stock_app:{source:'usb:vkvideo',requires:app.requires}}));
        const foreign=r.p('etc/systemd/system/hmi.service.d/zz-mgu-inputgate.conf');
        fixture.write(foreign,'preserve other controller tool');
        const account=r.p('var/opt/maga-vkvideo-d/state/vk-account.json');
        fixture.write(account,'retained account fixture');
        const removed=r.run(['uninstall','maga-vkvideo-back','--yes']);
        assert.strictEqual(removed.status,0,removed.out);
        assert(!fs.existsSync(r.tool('maga-vkvideo-back')),'the retired component is actually removed');
        assert(!fs.existsSync(r.p('etc/systemd/system/hmi.service.d/zzzz-vkvideo-back.conf')));
        assert(!fs.existsSync(r.p('etc/systemd/system/maga-vkvideo-back-check.service')));
        assert(fs.existsSync(r.entry('stock_app')),'the app itself remains installed');
        assert.strictEqual(fs.readFileSync(account,'utf8'),'retained account fixture');
        assert.strictEqual(fs.readFileSync(foreign,'utf8'),'preserve other controller tool');
        assert(!r.systemctlCalls().some(c=>/^(?:stop|restart|kill) hmi(?:\.service)?(?:\s|$)/.test(c)));
    }
    console.log('PASS: Store initially blocks BACK removal, then permits it after the 0.3.8 dependency update; both legacy versions uninstall without removing the app/account or restarting HMI');
}finally{fs.rmSync(fixture.T,{recursive:true,force:true});}
