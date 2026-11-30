'use strict';
const assert=require('assert'),fs=require('fs'),os=require('os'),path=require('path');
const idle=require('../../service/idle_route'),ident=require('../../service/audio_identity');
const Background=require('../../service/background_buttons').BackgroundButtons;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'vidrive-skip-notes-'));
const fd=ident.engineHasFile;
(async()=>{
    const b=new Background({opts:{stateDir:root}});
    b.note('press-next');b.note('skip-play-file');
    assert.strictEqual(typeof b.history,'function');
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(root,'background-buttons.json'))).map(e=>e.step),
        ['press-next','skip-play-file']);
    const names=['/A.m4a','/B.m4a','/C.m4a'];
    let current=names[2];
    const value=k=>({playerState:'PLAYER_STATE_PLAY',currentItemPath:[{name:current}],
        currentItemMetadata:[{key:'FILE_NAME',value:{stringValue:current}}],currentItemTime:{elapsed:500,total:123000}}[k]);
    const cc={getValue:async()=>[{mainConnectionID:4,sourceID:1046,sinkID:1024,connectionState:'CS_CONNECTED'}]};
    const mp={getValue:async k=>value(k)};
    const g={id:4,seen:true,revision:1,borrowed:true};
    const opts={nativeGrant:g,routeRevision:1,routeNotifications:true};
    ident.engineHasFile=(name,opened)=>!!opened && name===current;
    const files=names.map((file,i)=>({id:4,file,opened:{file,ino:i+1,dev:1},cc,mp}));
    idle.committed(g,files[1],files[0]);idle.committed(g,files[2],files[1]);
    idle.observe(opts,'currentItemPath',[{name:names[0]}]);
    idle.observe(opts,'currentItemMetadata',[{key:'FILE_NAME',value:{stringValue:names[1]}}]);
    assert.strictEqual(await idle.settled(g),true);
    assert.strictEqual(await ident.identity(value('currentItemMetadata'),files[2],'PLAYER_STATE_PLAY',
        [{name:'/other.mp3'}]),null);
    current=names[0];
    idle.observe(opts,'currentItemPath',[{name:current}]);assert.strictEqual(await idle.settled(g),false);
    console.log('PASS two previous own notifications, truthful former file, conflicting current path, diagnostic phases');
})().then(()=>{ident.engineHasFile=fd;fs.unlinkSync(path.join(root,'background-buttons.json'));fs.rmdirSync(root);},
    e=>{console.error(e);process.exitCode=1;});
