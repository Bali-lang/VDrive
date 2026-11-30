'use strict';
// Exercise actual Audio open/replay and its optional native cluster/HUD hook.
const assert=require('assert'),path=require('path'),fs=require('fs'),os=require('os');
const model=require('./idle/native-model'),openEngine=require('./idle/native-engine');
const playlist=require('../../service/native_playlist');
const service=path.resolve(__dirname,'../../service'),engine=openEngine();
const ids=Array.from({length:8},(_,i)=>'HUDVIDEO00'+i);

async function catalog(){
    const Audio=require('../../service/player_core').Audio,Buttons=require('../../service/media_buttons').MediaButtons;
    const root=fs.mkdtempSync(path.join(os.tmpdir(),'vdrive-hud-schema-'));
    const file=path.join(root,'de_bmw_infotainment_entertainment_mediaplayer_MediaPlayer.json');
    const cat=path.join(root,'catalog.json');fs.writeFileSync(cat,'{}');
    const description=(buttons,hud)=>{
        const v={serviceId:0xB042,version:{major:2,minor:0},instances:{OapGenericMedia:40},
            methods:{playFile:{},setTime:{},sendButtonEvent:{}},fields:{playerState:{},currentItemTime:{}},events:{playbackErrorEvent:{}}};
        if(hud){v.methods.createPlaylist={};v.methods.setCombiListMode={};}
        if(buttons){
            const b={n:'button',t:'Enum',e:{ITEM_NEXT:1,ITEM_PREV:2}},a={n:'action',t:'Enum',e:{PRESS:0,RELEASE:1}};
            v.fields.configureButtonEventForwarding={getter:{id:1},setter:{id:2},schema:{t:'Array',e:b}};
            v.events.buttonEventForward={schema:{t:'Struct',e:[b,a]}};
        }
        return v;
    };
    try{
        for(const c of [
            {old:[true,false],next:[true,true],want:[true,true]},
            {old:[false,false],next:[true,false],want:[true,false]},
            {old:[true,false],next:[false,true],want:[true,false]},
            {old:[false,true],next:[true,false],want:[false,true]}
        ]){
            fs.writeFileSync(file,JSON.stringify(description.apply(null,c.old)));
            const a=new Audio({srcGen:root,catalog:cat,log(){}},{});
            a.fromCatalog=async()=>({descs:{MediaPlayer:description.apply(null,c.next)}});
            const desc=(await a.descriptions()).MediaPlayer;
            assert.deepStrictEqual([Buttons.supports(desc),playlist.supported(desc)],c.want,
                'HUD schema upgrade must preserve the existing button API and vice versa');
        }
        console.log('PASS optional native playlist schema upgrades without losing button forwarding');
    }finally{
        fs.unlinkSync(file);fs.unlinkSync(cat);fs.rmdirSync(root);
    }
}

async function run(kind){
    const s=model.model(service,engine,'own');
    try{
        s.opts.idleSession={confirmed:false,foreground:()=>true};
        s.a.playlistSupported=true;
        const library={};ids.forEach((id,i)=>{library[id]={title:'Название '+i,channel:'Канал '+i};});
        const d={opts:s.opts,cur:{id:ids[0],title:'Текущий ролик'},gen:1,
            queue:ids.slice(),queueIndex:0,library:()=>library,log:()=>{}};
        const p=new playlist.NativePlaylist(d),calls=[];
        s.opts.beforeNativeFile=(a,current)=>p.beforeFile(a,current);
        const rpc=s.a.mp.callMethod.bind(s.a.mp);
        s.a.mp.callMethod=async(k,q)=>{
            calls.push({k,q,logical:k==='createPlaylist'?p.player(s.a.mp).publishing.rows.map(x=>x.id):undefined});
            if(k==='createPlaylist'){
                if(kind==='unsupported')return {EntError:'NOT_SUPPORTED'};
                if(kind==='cancel'){d.gen++;return {EntError:'OK'};}
                s.state='PLAYER_STATE_STOP'; // observed by upstream: lists can stop the decoder
            }
            return rpc(k,q);
        };
        let error;
        try{await s.a.play(s.first,()=>s.current);}catch(e){error=e;}
        if(kind==='cancel'){
            assert(error);assert(!calls.some(c=>c.k==='playFile' || c.k==='setCombiListMode'));
            console.log('PASS playlist cancellation before native file');return;
        }
        if(error)throw error;
        const created=calls.find(c=>c.k==='createPlaylist').q.newPlaylist;
        assert.strictEqual(created.length,6);
        assert.deepStrictEqual(calls.find(c=>c.k==='createPlaylist').logical,ids.slice(0,6));
        assert(created.every(x=>Buffer.isBuffer(x.id) && x.id.length===11));
        assert.strictEqual(new Set(created.map(x=>x.id.toString('ascii'))).size,6);
        assert.strictEqual(created[0].metadata[0].value.stringValue,'Текущий ролик');
        assert.strictEqual(created[5].metadata[1].value.stringValue,'Канал 5');
        assert.deepStrictEqual(calls.map(x=>x.k).filter(k=>!['connect'].includes(k)),
            kind==='unsupported'?['createPlaylist','playFile']:['createPlaylist','setCombiListMode','playFile']);
        const begin=calls.length;
        await s.a.replay(s.full,undefined,()=>s.current);
        assert.deepStrictEqual(calls.slice(begin).map(c=>c.k),['playFile'],'same-item audio windows do not rebuild the list');
        d.gen++;d.cur={id:ids[1],title:library[ids[1]].title};d.queueIndex=1;
        const next=calls.length;
        await s.a.replay(s.first,undefined,()=>s.current);
        assert.deepStrictEqual(calls.slice(next).map(c=>c.k),kind==='unsupported'?['playFile']:['createPlaylist','playFile']);
        if(kind!=='unsupported')assert.deepStrictEqual(calls[next].logical,ids.slice(1,7));
        assert.strictEqual(calls.filter(c=>c.k==='setCombiListMode').length,kind==='unsupported'?0:1);
        await s.a.release();if(s.opts.borrowClosing)await s.opts.borrowClosing;
        const acquired=calls.length;
        s.opts.idleSession={confirmed:false,foreground:()=>true};
        await s.a.play(s.full,()=>s.current);
        assert.deepStrictEqual(calls.slice(acquired).map(c=>c.k),kind==='unsupported'?['playFile']:['createPlaylist','playFile'],
            'a new ownership grant rebuilds the list even for the same item and queue');
        console.log('PASS playlist '+kind+': current + five next, before play, cached across audio windows, mode once');
        library[ids[1]].title=ids[1];d.cur.title='';library[ids[2]].title='x\n\u0000y';
        const cleaned=playlist.entries(d);
        assert.strictEqual(cleaned[0].metadata[0].value.stringValue,'Видео','never show the opaque cache ID');
        assert.strictEqual(cleaned[1].metadata[0].value.stringValue,'x y');
        assert(!playlist.supported({methods:{createPlaylist:{}}}));
        assert(playlist.supported({methods:{createPlaylist:{},setCombiListMode:{}}}));
    }finally{await s.dispose();}
}
(async()=>{await engine.ready;for(const kind of ['supported','unsupported','cancel'])await run(kind);await catalog();})()
    .catch(e=>{console.error(e.stack);process.exitCode=1;}).then(()=>engine.close());
