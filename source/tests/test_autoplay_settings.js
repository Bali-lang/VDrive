'use strict';
// Actual persisted Settings, native-mirror binding, Ui, app controller and
// Display touch/rotary dispatch. Only BMW component RPCs and media are fixtures.
const assert=require('assert'),fs=require('fs'),path=require('path'),os=require('os');
const ui=require('./test_ui');
const root=path.resolve(__dirname,'..');
const runtimeRoot=process.env.VDRIVE_SETTINGS_SOURCE || root;
const kit=fs.readFileSync(path.join(runtimeRoot,'kit/runtime/mgu.js'),'utf8');
const settingsClass=kit.match(/class Settings[\s\S]*?\n}\n/)[0];
const uiClass=kit.match(/class Ui \{[\s\S]*?\n}\n/)[0];
const wire=kit.slice(kit.indexOf('function wireSettings(ctx) {'),kit.indexOf('// widget text cells:'));
function declaration(relative,packed) {
    const payload=path.join(runtimeRoot,'app',packed);
    return fs.existsSync(payload)?payload:path.join(runtimeRoot,'app-resources',relative);
}
const spec=JSON.parse(fs.readFileSync(declaration('javascript/kit/app-spec.json','javascript/kit/app-spec.json'),'utf8'));
const native=JSON.parse(fs.readFileSync(declaration('rhmiData/uiDescriptions/ID7/uiDescription.json','rhmiData/uiDescriptions/ID7/uiDescription.json'),'utf8'));
const temp=fs.mkdtempSync(path.join(os.tmpdir(),'vdrive-autoplay-settings-'));
const calls=[],warnings=[],errors=[];
const log={info(){},warn(...a){warnings.push(a.join(' '));},error(...a){errors.push(a.join(' '));}};
const Settings=new Function('fs','path','DATA_DIR','log',settingsClass+'\nreturn Settings;')(fs,path,temp,log);
const Ui=new Function('log','HmiText','SPEC',uiClass+'\nreturn Ui;')(log,class {
    set(c,name,row,cell,value){calls.push({name,cell,value});return Promise.resolve();}
},spec);
const wireSettings=new Function('SPEC','listSheet',wire+'\nreturn wireSettings;')(spec,()=>{});
const components={};
function collect(nodes){Object.values(nodes||{}).forEach(c=>{
    if(c.name)components[c.name]={on(){},setValue(...args){
        calls.push({name:c.name,args});
        if(c.type==='dropDownMenu' && args[0]==='SelectedItem' && args[1]>=(c.rows||[]).length)
            return Promise.reject(new Error('native dropdown row out of range'));
        return Promise.resolve();
    }};
    collect(c.components);
});}
collect(native.containers);
const nativeUi=new Ui({rhmiApplication:{getByName:name=>components[name]}});
function reload(){return new Settings(spec.settings);}
async function flush(){await Promise.resolve();await Promise.resolve();}
(async()=>{
    const settings=reload();
    await wireSettings({ui:nativeUi,settings,display:{sheet:null}});
    const h=ui.harness({settingsStore:settings,log});
    h.press('nav:settings');
    const initial=settings.get('autoplay');
    for(let i=0;i<4;i++){
        h.press('autoplay:toggle');await flush();
        const expected=i%2===0?!initial:initial;
        assert.strictEqual(h.state.autoplay,expected);
        assert.strictEqual(reload().get('autoplay'),expected,'actual settings file persists toggle');
        assert.strictEqual(h.commandsOf('diagnostic_client').length,0,'custom setting must not produce interface error: '+JSON.stringify(h.last('diagnostic_client')));
        h.advance(31000);
    }
    h.attachController();
    let target=h.targets().find(t=>t.key==='autoplay:toggle');
    h.touch(1,target.x+target.w/2,target.y+target.h/2);
    h.touch(3,target.x+target.w/2,target.y+target.h/2);await flush();
    assert.strictEqual(reload().get('autoplay'),!initial);
    h.land('autoplay:toggle');h.knobPress();await flush();
    assert.strictEqual(reload().get('autoplay'),initial);
    assert.strictEqual(h.commandsOf('diagnostic_client').length,0);
    h.changeSetting('autoplay',true);
    const item=ui.item(130);
    h.emit({ev:'feed',which:'home',items:[item]});h.actions.play(item);h.tick();
    h.emit({ev:'state',state:'playing',id:item.id,generation:7});
    h.emit({ev:'state',state:'ended',id:item.id,generation:7,endToken:'persisted-next'});
    assert.strictEqual(h.last('advanceEnded').endToken,'persisted-next');
    assert.strictEqual(h.backgrounds.slice(-1)[0],true,'keep existing UI alive between EOF and next preparing');
    h.changeSetting('autoplay',false);
    assert.strictEqual(h.backgrounds.slice(-1)[0],false,'turning autoplay off releases a completed-item hold');
    h.emit({ev:'state',state:'playing',id:item.id,generation:8});
    const count=h.commandsOf('advanceEnded').length;
    h.emit({ev:'state',state:'ended',id:item.id,generation:8,endToken:'disabled-next'});
    assert.strictEqual(h.commandsOf('advanceEnded').length,count);
    assert.strictEqual(h.backgrounds.slice(-1)[0],false);
    h.changeSetting('autoplay',true);
    h.emit({ev:'state',state:'playing',id:item.id,generation:9});
    h.emit({ev:'state',state:'ended',id:item.id,generation:9,endToken:'pending-next'});
    assert.strictEqual(h.backgrounds.slice(-1)[0],true);
    h.emit({ev:'disconnected'});assert.strictEqual(h.backgrounds.slice(-1)[0],false);
    h.changeSetting('autoplay',false);h.changeSetting('autoplay',true);
    assert.strictEqual(h.backgrounds.slice(-1)[0],false,'offline settings cannot retain a disconnected playback');
    h.emit({ev:'connected'});h.emit({ev:'state',state:'idle',id:null});
    assert.strictEqual(h.commandsOf('diagnostic_client').length,0);
    assert.deepStrictEqual(errors,[]);
    h.changeSetting('quality','720');h.changeSetting('autoplay',true);await flush();
    assert.strictEqual(h.commandsOf('diagnostic_client').length,0,'legacy dropdown mismatch must not affect the custom settings');
    assert.deepStrictEqual(calls,[],'custom VDrive controls do not issue unused native settings RPCs');
    assert.deepStrictEqual(warnings,[]);
    const generic=Object.assign({},spec);delete generic.nativeSettings;
    const nativeWire=new Function('SPEC','listSheet',wire+'\nreturn wireSettings;')(generic,()=>{});
    const nativeSettings=new Settings(spec.settings.filter(s=>s.key==='allowVideoInMotion'));
    await nativeWire({ui:nativeUi,settings:nativeSettings,display:{sheet:null}});
    nativeSettings.set('allowVideoInMotion',true);await flush();
    assert(calls.some(c=>c.name==='SET_ALLOWVIDEOINMOTION'),'native settings remain supported by default');
    console.log('PASS real autoplay settings: persistence, touch/knob, custom720p settings, enabled/disabled EOF, zero UI faults and default native compatibility');
})().catch(e=>{console.error(e.stack||e);process.exitCode=1;}).then(()=>{
    require('child_process').execFileSync('rm',['-rf','--',temp]);
});
