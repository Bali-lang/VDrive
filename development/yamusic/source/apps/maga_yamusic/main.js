'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const mgu=require('./kit/mgu'),Images=require('./kit/record'),Parked=require('./kit/parked');
const View=require('./view'),Connection=require('./connection').Connection,spell=require('./speller').spell;
const Volume=require('./volume'),Widget=require('./widget'),Wheel=require('./wheel');
const HUD=require('./hud'),Knurl=require('./wheel_knurl');
const TrackSheet=require('./track_sheet');
const Memory=require('./memory');
const TraceWatch=require('./trace_watch');
function start(ctx){
    const originalTheme=ctx.display&&ctx.display.theme;
    const appTheme=typeof originalTheme==='function'?()=>Object.assign({},originalTheme.call(ctx.display),{bg:View.C.bg,text:View.C.text,dim:View.C.dim,accent:View.C.yellow,sel:View.C.yellow,selText:'#ffffff',pageDrawsFocus:true}):null;
    if(appTheme)ctx.display.theme=appTheme;
    function restoreTheme(){if(appTheme&&ctx.display.theme===appTheme)ctx.display.theme=originalTheme;}
    const state={mode:'home',section:'liked',items:[],queue:[],offset:0,page:0,more:false,query:'',kind:'track',title:'',
        account:{connected:false},auth:{state:'signed_out'},player:{state:'idle'},network:'direct',connected:false,
        loading:false,waveStarting:false,error:'',retryAppend:false,notice:'',focus:'nav:home',covers:{},phase:0,scrubMs:null,quality:'nq',volume:{available:false},menu:null,transition:1,
        offline:{enabled:false,mode:'online',limitMb:500,count:0,usedBytes:0,readyIds:[]},queueRevision:0,hudGate:false,
        moving:true,collectionTab:'liked',homePersonal:{},likedCover:'',likedCount:null,searchHistory:[],searchTabs:{},containerItem:null,cacheBytes:0,cacheClearing:false};
    let dirty=true,last=null,pending=null,sequence=0,focusNext=state.focus,spelling=false,noticeUntil=0,authPoll=0,clockAt=0,clockMinute=null,gesture=null,closed=false;
    const memory=Memory.watch(ctx.log);
    let hud=null,rotaryReady=false,hudInputReady=false,hudInputEpoch=0;
    const stack=[],coverPending=new Map(),coverFailures=new Map(),coverRetryAt=new Map(),holds=new Map(),homeRequests=new Map();let coverTimer=null,scrubTimer=null,authRedirect=null,likedRid=null,homeSequence=0;
    const coverUse=new Map();let coverSerial=0,waveGeneration=0;
    let visible=ctx.ui && typeof ctx.ui.isVisible==='function'?!!ctx.ui.isVisible('VIEW'):true,animationAt=0,transitionAt=0,scene='',coverScene='';
    let backgroundHeld=null;
    const trace=TraceWatch.watch(ctx,()=>({mode:state.mode,state:state.player.state,gen:state.player.generation,
        index:state.player.index,count:state.queue.length,elapsed:state.player.elapsed,total:state.player.total,
        visible,background:backgroundHeld===true,connected:state.connected,covers:Object.keys(state.covers).length}));
    const widget=Widget.attach(ctx,state,()=>covers(true),()=>{if(state.player.item)openPlayer();});
    const volume=Volume.watch(ctx,value=>{state.volume=Object.assign({},state.volume,value);widget.update();dirty=true;});
    const parked=Parked.watch(ctx,ctx.log,{strict:true});
    try{const asset=require('./wave_asset'),pixels=require('zlib').inflateSync(Buffer.from(asset.data,'base64'));if(pixels.length===asset.w*asset.h*4){Images.setImage(42,asset.w,asset.h,pixels);state.waveImageId=42;}}catch(error){/* static canvas gradient is the software fallback */}
    function note(text){state.notice=String(text||'');noticeUntil=Date.now()+6500;dirty=true;}
    function syncNavigation(){
        if(!ctx.navigationDepth)return;
        const base=state.mode==='home'?0:stack.length+(stack[0] && stack[0].mode==='home'?0:1);
        ctx.navigationDepth(base + Number(!!state.menu && !(ctx.display && ctx.display.sheet)) +
            Number(state.scrubMs!==null));
    }
    function focus(key){syncNavigation();state.focus=key;focusNext=key;dirty=true;}
    function send(command){
        if(['play','wave','pause','resume','toggle','seek','next','previous','queue_play','stop','release_audio','hud_select','logout','quality','network','browse'].indexOf(command.cmd)>=0)trace.record('action',{command:command.cmd,ms:command.ms});
        if(!state.connected){note('Нет связи со службой. Ожидаем подключения.');return false;}return link.send(command);
    }
    function holdBackground(){const on=state.connected && (state.player.state==='playing'||state.player.state==='loading');if(backgroundHeld!==on){backgroundHeld=on;trace.record('view',{background:on});}if(ctx.background)ctx.background('music',on);}
    function snapshot(){return {mode:state.mode,section:state.section,items:state.items.slice(),offset:state.offset,page:state.page,more:state.more,query:state.query,kind:state.kind,title:state.title,focus:state.focus,container:state.container,containerItem:state.containerItem,collectionTab:state.collectionTab,error:state.error,retryAppend:state.retryAppend,reload:!!pending&&!pending.append,append:!!pending&&pending.append};}
    function remember(){stack.push(snapshot());if(stack.length>12)stack.shift();}
    function enterPlayer(){
        if(state.mode!=='player')remember();
        sequence++;pending=null;state.loading=false;gesture=null;state.scrubMs=null;cancelHolds();clearTimeout(scrubTimer);
        state.mode='player';focus('player:toggle');
    }
    function signed(){if(state.account.connected)return true;profile();return false;}
    function cancelHolds(){holds.forEach(value=>clearTimeout(value.timer));holds.clear();}
    function hold(key,down,on,tap,long){
        if(down){
            const scope=sequence+':'+state.mode+':'+state.player.generation+':'+state.queueRevision,value={fired:false,scope:scope};
            if(holds.has(key))clearTimeout(holds.get(key).timer);
            value.timer=setTimeout(()=>{if(holds.get(key)!==value || value.scope!==sequence+':'+state.mode+':'+state.player.generation+':'+state.queueRevision)return;value.fired=true;long();},600);
            if(value.timer.unref)value.timer.unref();holds.set(key,value);
        }else{const value=holds.get(key);if(!value)return;clearTimeout(value.timer);holds.delete(key);if(on && !value.fired)tap();}
    }
    function homeData(only){
        if(!state.connected || !state.account.connected || state.offline.mode==='offline')return;
        if(!only){homeRequests.clear();state.homePersonal={};}
        (only?[only]:['premiere','daily','stash']).forEach(key=>{
            homeRequests.forEach((value,rid)=>{if(value===key)homeRequests.delete(rid);});
            const rid='home-personal:'+String(++homeSequence);homeRequests.set(rid,key);
            state.homePersonal[key]={loading:true};send({cmd:'browse',section:'personal',id:key,page:0,rid:rid});
        });
        if(!only){likedRid='home-liked:'+String(++homeSequence);send({cmd:'browse',section:'liked',page:0,rid:likedRid});}
    }
    function personal(key){
        if(!signed())return;
        if(state.offline.mode==='offline'){note('Персональные подборки доступны при подключении к сети');return;}
        const row=state.homePersonal[key];
        if(row && row.item){openContainer(row.item);return;}
        note(row && row.loading?'Подборка загружается…':row && row.error || 'Яндекс ещё не подготовил эту подборку');
        if(!row || !row.loading)homeData(key);
    }
    function request(append){
        if(!state.connected || !state.account.connected)return;
        if(state.mode==='search' && !state.query){state.items=[];state.loading=false;dirty=true;return;}
        const page=append?state.page+1:0;
        state.retryAppend=false;pending={rid:String(++sequence),append:!!append,baseCount:append?state.items.length:0,at:Date.now(),page:page};state.loading=true;state.error='';dirty=true;
        send({cmd:'browse',section:state.section,page:page,q:state.query,kind:state.kind,id:state.container||'',rid:pending.rid});
    }
    function nav(mode){
        if(state.menu)closeMenu();
        if(['liked','playlists','albums'].indexOf(mode)>=0){state.collectionTab=mode;mode='collection';}
        sequence++;
        if(state.mode!==mode)remember();pending=null;gesture=null;state.scrubMs=null;cancelHolds();clearTimeout(scrubTimer);
        state.mode=mode;state.offset=0;state.items=[];state.page=0;state.more=false;state.error='';state.retryAppend=false;state.loading=false;state.menu=null;coverFailures.clear();coverRetryAt.clear();coverScene='';
        focus('nav:'+mode);
        if(mode==='home'){homeData();return;}
        if(mode==='queue'){send({cmd:'queue'});if(state.queue.length)focus('row:'+Math.max(0,state.player.index||0));return;}
        if(mode==='offlineSettings'){focus('offline:auto');return;}
        if(mode==='settings'){focus('network:direct');send({cmd:'cache_status'});return;}
        if(mode==='collection'){state.section=state.collectionTab;state.title='Коллекция';if(signed())request(false);return;}
        if(['liked','playlists','albums','search','downloads'].indexOf(mode)>=0){state.section=mode;state.title=mode==='liked'?'Мне нравится':mode==='playlists'?'Плейлисты':mode==='albums'?'Альбомы':mode==='downloads'?'Скачанные треки':'Поиск';if(signed())request(false);}
    }
    function profile(){if(state.account.connected){nav('settings');return;}sequence++;if(state.mode!=='profile')remember();state.mode='profile';pending=null;gesture=null;state.scrubMs=null;focus('auth:start');}
    function back(){
        if(state.menu){closeMenu();return true;}
        sequence++;
        pending=null;gesture=null;state.scrubMs=null;cancelHolds();clearTimeout(scrubTimer);
        while(stack.length && !state.account.connected && ['search','collection','container','downloads','queue','player'].includes(stack[stack.length-1].mode))stack.pop();
        if(stack.length){
            const point=stack.pop(),reload=point.reload,append=point.append;delete point.reload;delete point.append;
            Object.assign(state,point,{loading:false});focus(state.focus);
            if(reload||append)request(append);
            return true;
        }
        if(state.mode!=='home'){state.mode='home';state.items=[];state.error='';focus('nav:home');return true;}
        return false;
    }
    function visibleCount(){return View.listBox(state).count;}
    function move(delta){
        const items=state.mode==='queue'?state.queue:state.items;if(!items.length)return false;
        let index=/^row:(\d+)$/.test(state.focus)?Number(state.focus.slice(4)):state.offset;
        index=Math.max(0,Math.min(items.length-1,index+Math.trunc(delta)));
        if(state.focus==='row:'+index)return false;
        if(index<state.offset)state.offset=index;else if(index>=state.offset+visibleCount())state.offset=index-visibleCount()+1;
        focus('row:'+index);
        // The renderer can deliver turn and press together, even across a page
        // boundary. Publish the new target before Display handles the press.
        if(visible && last && last.own)drawFrame();
        if(state.mode!=='queue' && state.more && !state.loading && index>=items.length-3)request(true);
        return true;
    }
    function openPlayer(){if(!state.player.item){note('Сначала выбери трек.');return;}enterPlayer();}
    function openContainer(row){
        if(!row || row.type==='track')return;remember();state.mode='container';state.section=row.type;state.container=row.id;state.containerItem=row;state.title=row.title;
        state.items=[];state.offset=0;state.page=0;state.more=false;focus('container:back');request(false);
    }
    function item(index){
        if(state.mode==='queue'){send({cmd:'queue_play',index:index});openPlayer();return;}
        const row=state.items[index];if(!row)return;
        if(row.type==='track'){
            if(row.available===false){note('Этот трек недоступен для прослушивания.');return;}
            const items=state.items.filter(i=>i.type==='track'),chosen=items.indexOf(row);
            send({cmd:'play',items:items,index:chosen,context:{section:state.section,title:state.title,id:state.container||'',q:state.query,kind:state.kind,page:state.page,more:state.more}});
            enterPlayer();
        }else{
            openContainer(row);
        }
    }
    async function search(){
        if(spelling)return;
        if(parked.moving()){note('Ввод поиска доступен на стоянке.');return;}
        spelling=true;const ticket=++sequence;
        try{
            if(ctx.display && ctx.display.setNativeInput)ctx.display.setNativeInput(true);
            const value=await spell(ctx.app,'Найти музыку');
            if(closed || ticket!==sequence || value===null)return;
            if(state.mode!=='search')remember();state.mode='search';state.section='search';state.query=String(value).trim().slice(0,300);state.searchTabs={};state.items=[];state.page=0;state.offset=0;state.more=false;
            focus('search:input');if(signed())request(false);
        }catch(e){note('Не удалось открыть поиск: '+e.message);}finally{spelling=false;if(ctx.display && ctx.display.setNativeInput)ctx.display.setNativeInput(false);dirty=true;}
    }
    function seek(ms){if(!state.player.item)return;const value=Math.min(Math.max(0,Math.floor(Number(ms)||0)),Math.max(0,(state.player.total||0)-1000));send({cmd:'seek',ms:value});}
    function scrubPress(){
        if(state.scrubMs===null){state.scrubMs=state.player.elapsed||0;armScrub();}
        else{seek(state.scrubMs);state.scrubMs=null;clearTimeout(scrubTimer);}
        dirty=true;
    }
    function armScrub(){clearTimeout(scrubTimer);scrubTimer=setTimeout(()=>{state.scrubMs=null;dirty=true;},5000);if(scrubTimer.unref)scrubTimer.unref();}
    function scrubTurn(delta){
        if(state.scrubMs===null)return false;
        state.scrubMs=Math.max(0,Math.min(state.player.total||0,state.scrubMs+delta*5000));armScrub();dirty=true;return true;
    }
    function closeMenu(){const menu=state.menu,previous=menu && menu.focus;state.menu=null;if(menu && menu.native && ctx.display && ctx.display.closeSheet)ctx.display.closeSheet();focus(previous||'player:more');}
    function openMenu(menu){
        menu.focus=state.focus;state.menu=menu;focus('menu:'+menu.buttons[0].key);
        menu.native=TrackSheet.open(ctx,menu,menuAction,()=>{if(state.menu===menu){state.menu=null;focus(menu.focus);}});dirty=true;
    }
    function trackMenu(index,queue){
        const row=index<0?state.player.item:(queue||state.mode==='queue'?state.queue:state.items)[index];
        if(!row || row.type!=='track')return;
        const ready=(state.offline.readyIds||[]).indexOf(row.id)>=0;
        const buttons=[{key:'next',label:'Играть следующим'},{key:'end',label:'В конец очереди'},{key:'trackWave',label:'Волна по треку'}];
        if(row.artistId)buttons.push({key:'artistWave',label:'Волна по артисту'});
        buttons.push({key:'dislike',label:'Не рекомендовать'},{key:'download',label:ready?'Удалить с диска':'Скачать'},{key:'repeat',label:'Повтор: '+(state.player.repeat==='one'?'один':state.player.repeat==='all'?'все':'выкл.')},{key:'close',label:'Отмена'});
        openMenu({kind:'track',item:row,title:row.title,buttons:buttons});
    }
    function wave(seed){
        if(state.offline.mode==='offline'){note('Волна доступна при подключении к сети');return;}
        if(state.waveStarting || !signed() || !send({cmd:'wave',seed:seed||''}))return;
        waveGeneration=Number(state.player.generation)||0;state.waveStarting=true;enterPlayer();
        dirty=true;
    }
    function menuAction(kind){
        const menu=state.menu;if(!menu)return;const selected=menu.item;closeMenu();
        if(kind==='close')return;
        if(menu.kind==='quality'){send({cmd:'quality',quality:kind});return;}
        if(menu.kind==='confirm'){
            if(kind!=='confirm')return;
            if(send({cmd:menu.operation}) && menu.operation==='clear_cache')state.cacheClearing=true;return;
        }
        if(kind==='repeat'){send({cmd:'repeat',mode:state.player.repeat==='off'?'all':state.player.repeat==='all'?'one':'off'});return;}
        if(!selected)return;
        if(kind==='next'||kind==='end')send({cmd:'queue_add',items:[selected],where:kind});
        else if(kind==='trackWave')wave('track:'+selected.id);
        else if(kind==='artistWave' && selected.artistId)wave('artist:'+selected.artistId);
        else if(kind==='like')send({cmd:'like',id:selected.id,on:!selected.liked});
        else if(kind==='dislike')send({cmd:'dislike',id:selected.id,on:true});
        else if(kind==='download'){
            const ready=Array.isArray(state.offline.readyIds) && state.offline.readyIds.indexOf(selected.id)>=0;
            send(ready?{cmd:'offline_remove',id:selected.id}:{cmd:'offline_add',items:[selected]});
        }
    }
    function ask(operation,title){openMenu({kind:'confirm',operation:operation,title:title,buttons:[{key:'confirm',label:operation==='logout'?'Выйти':'Подтвердить',danger:operation==='logout'},{key:'close',label:'Отмена'}]});}
    function searchSaved(query){
        if(!signed())return;state.mode='search';state.section='search';state.query=String(query).slice(0,300);state.searchTabs={};state.items=[];state.offset=0;state.page=0;state.more=false;focus('search:input');request(false);
    }
    function kind(value){
        if(value===state.kind)return;
        if(!pending||pending.append||pending.cached)state.searchTabs[state.kind]={items:state.items.slice(),offset:state.offset,page:state.page,more:state.more,error:state.error};
        pending=null;state.loading=false;state.kind=value;
        const saved=state.searchTabs[value];if(saved){Object.assign(state,saved);focus(saved.items.length?'row:'+saved.offset:'search:input');}
        else{state.items=[];state.offset=0;state.page=0;state.more=false;state.error='';request(false);}dirty=true;
    }
    const actions={nav:nav,profile:profile,back:back,item:item,move:move,search:search,openPlayer:openPlayer,
        openContainer:openContainer,hold:hold,searchSaved:searchSaved,collectionTab:section=>{state.collectionTab=section;nav('collection');},
        playContainer:shuffle=>{if(!state.items.some(row=>row.type==='track' && row.available!==false))return;send({cmd:'shuffle',on:shuffle});item(state.items.findIndex(row=>row.type==='track'&&row.available!==false));},
        queueItem:index=>send({cmd:'queue_play',index:index}),queueMenu:index=>trackMenu(index,true),
        trackMenu:trackMenu,menuAction:menuAction,closeMenu:closeMenu,quality:quality=>send({cmd:'quality',quality:quality}),
        qualityMenu:()=>openMenu({kind:'quality',title:'Качество для следующих треков',buttons:[{key:'lossless',label:'Превосходное · FLAC',on:state.quality==='lossless'},{key:'nq',label:'Оптимальное · MP3',on:state.quality==='nq'}].filter(item=>!state.availableQualities||state.availableQualities.indexOf(item.key)>=0).concat([{key:'close',label:'Закрыть'}])}),
        askClear:()=>ask('clear_cache','Очистить временный буфер?'),askLogout:()=>ask('logout','Выйти из аккаунта?'),askOfflineClear:()=>ask('offline_clear','Удалить скачанные треки?'),
        retry:()=>request(!!state.retryAppend),kind:kind,
        wave:()=>wave(''),personal:personal,
        trackWave:()=>{const item=state.player.item;if(item && /^\d{1,24}$/.test(String(item.id)))wave('track:'+item.id);},
        toggle:()=>send({cmd:'toggle'}),next:()=>send({cmd:'next'}),previous:()=>send({cmd:'previous'}),stop:()=>send({cmd:'stop'}),seek:seek,scrubPress,scrubTurn,
        like:()=>{const i=state.player.item;if(i)send({cmd:'like',id:i.id,on:!i.liked});},
        shuffle:()=>send({cmd:'shuffle',on:!state.player.shuffle}),
        repeat:()=>send({cmd:'repeat',mode:state.player.repeat==='off'?'all':state.player.repeat==='all'?'one':'off'}),
        authStart:()=>{if(send({cmd:'auth_start'}))state.auth={state:'starting'};dirty=true;},
        authCancel:()=>{if(state.connected)send({cmd:'auth_cancel'});state.auth={state:'signed_out'};back();},
        logout:()=>send({cmd:'logout'}),network:mode=>send({cmd:'network',mode:mode}),clear:()=>send({cmd:'clear_cache'}),
        offlineConfigure:options=>send(Object.assign({cmd:'offline_configure'},options)),
        offlineSync:()=>send({cmd:'offline_sync'}),offlineClear:()=>send({cmd:'offline_clear'})};
    function clearAccountView(){
        sequence++;stack.length=0;pending=null;state.waveStarting=false;state.items=[];state.queue=[];
        state.homePersonal={};homeRequests.clear();state.searchHistory=[];state.searchTabs={};state.query='';state.kind='track';
        state.container=null;state.containerItem=null;state.title='';state.likedCover='';state.likedCount=null;likedRid=null;
        state.offset=0;state.page=0;state.more=false;state.loading=false;state.error='';state.notice='';
        if(state.menu)closeMenu();gesture=null;state.scrubMs=null;cancelHolds();clearTimeout(scrubTimer);clearTimeout(authRedirect);
    }
    function accountChanged(next){
        return state.account.connected && (!next.connected || String(next.uid||'')!==String(state.account.uid||''));
    }
    function receive(message){
        if(closed)return;
        switch(message.ev){
        case 'connected':state.connected=true;trace.record('link',{state:'connected'});send({cmd:'hello',version:ctx.spec&&ctx.spec.version});publishHud();send({cmd:'controls_report',text:wheel.status()});break;
        case 'disconnected':trace.record('link',{state:'disconnected',connected:false,reason:'socket'});hudInputEpoch++;state.connected=false;state.hudGate=false;state.waveStarting=false;state.cacheClearing=false;pending=null;state.loading=false;coverPending.clear();clearTimeout(coverTimer);coverTimer=null;coverScene='';gesture=null;state.scrubMs=null;break;
        case 'hello':{
            trace.record('client',{peerVersion:message.version});
            const nextAccount=message.account||{connected:false};
            if(accountChanged(nextAccount)){
                clearAccountView();state.mode=nextAccount.connected?'home':'profile';focus(nextAccount.connected?'nav:home':'auth:start');
            }
            state.availableQualities=Array.isArray(message.availableQualities)?message.availableQualities.filter(q=>['nq','lossless'].indexOf(q)>=0):null;state.hudGate=message.hudWheelGate===true;state.account=nextAccount;state.auth=message.auth||state.auth;state.player=message.player||state.player;state.network=message.network||'direct';state.quality=message.quality||'nq';state.offline=message.offline||state.offline;state.searchHistory=message.searchHistory||[];state.cacheBytes=message.cacheBytes||0;widget.update();homeData();if(['collection','liked','playlists','albums','search','container','downloads'].indexOf(state.mode)>=0 && state.account.connected)request(false);break;}
        case 'browse':
            if(homeRequests.has(String(message.rid))){const key=homeRequests.get(String(message.rid));homeRequests.delete(String(message.rid));const item=(message.items||[]).find(row=>row.type==='playlist' && row.personalKey===key);state.homePersonal[key]=item?{item:item}:{error:'Яндекс ещё не подготовил подборку'};coverScene='';break;}
            if(String(message.rid||'').indexOf('home-personal:')===0)break;
            if(String(message.rid)===likedRid){const first=(message.items||[])[0];state.likedCover=first && first.cover||'';state.likedCount=typeof message.total==='number'?message.total:null;coverScene='';break;}
            if(!pending || String(message.rid)!==pending.rid)return;
            state.items=pending.append?state.items.slice(0,pending.baseCount).concat(message.items||[]):message.items||[];state.page=message.page||0;state.more=message.more===true;state.title=message.title||state.title;state.loading=false;
            if(message.cached)pending.cached=true;else pending=null;
            state.offset=Math.min(state.offset,Math.max(0,state.items.length-visibleCount()));
            const selected=/^row:(\d+)$/.exec(state.focus);
            if(selected&&state.items.length&&Number(selected[1])>=state.items.length)focus('row:'+(state.items.length-1));
            coverScene='';
            if(state.section==='liked' && typeof message.total==='number')state.likedCount=message.total;
            if(state.items.length && state.focus.indexOf('row:')!==0)focus('row:0');break;
        case 'player':
            if(message.generation!==state.player.generation||message.state!==state.player.state)trace.record('player',{gen:message.generation,state:message.state,index:message.index});
            if(message.generation!==state.player.generation || (message.item && message.item.id)!==(state.player.item && state.player.item.id)){
                gesture=null;state.scrubMs=null;clearTimeout(scrubTimer);cancelHolds();
            }
            if(!!state.player.serviceControls!==!!message.serviceControls && wheel.reset)wheel.reset();state.player=message;if((message.item || message.state==='error') && (!Number.isInteger(message.generation)||message.generation>waveGeneration))state.waveStarting=false;widget.update();if(message.item && state.mode==='player' && state.focus==='wave')focus('player:toggle');break;
        case 'time':{
            const player=state.player;
            if(player.elapsed===message.elapsed && player.total===message.total)return;
            player.elapsed=message.elapsed;player.total=message.total;
            // The mini-player also shows progress on settings and collection pages.
            if(player.item && !(state.mode==='profile' && !state.account.connected))dirty=true;
            return;
        }
        case 'volume':if(!message.interrupted){state.volume=Object.assign({},state.volume,message);widget.update();}break;
        case 'queue':{
            state.queue=message.items||[];state.queueRevision=message.revision||0;state.player.index=message.index;coverScene='';
            if(state.mode==='queue'){
                state.offset=Math.min(state.offset,Math.max(0,state.queue.length-visibleCount()));
                const row=/^row:(\d+)$/.exec(state.focus);
                if(state.queue.length && (state.focus==='nav:queue'||row && Number(row[1])>=state.queue.length))
                    focus('row:'+Math.max(0,Math.min(state.queue.length-1,message.index||0)));
            }
            break;
        }
        case 'hud_gate':if(state.hudGate && message.available!==true)hudInputEpoch++;state.hudGate=message.available===true;if(!state.hudGate)hud.hide();break;
        case 'hud':break; // Preview is local; legacy asynchronous echoes cannot move it twice.
        case 'auth':state.auth=message;authPoll=0;if(message.state==='waiting'&&state.mode==='profile')focus('auth:cancel');else if(message.state==='signed_in' && state.mode==='profile'){clearTimeout(authRedirect);authRedirect=setTimeout(()=>{if(!closed && state.account.connected && state.mode==='profile')nav('home');},1000);if(authRedirect.unref)authRedirect.unref();}break;
        case 'account':
            if(!message.connected || accountChanged(message)){
                clearAccountView();state.mode=message.connected?'home':'profile';state.auth={state:message.connected?'signed_in':'signed_out'};
                focus(message.connected?'nav:home':'auth:start');
            }
            state.account=message;if(message.connected)send({cmd:'hello'});
            break;
        case 'quality':state.quality=message.quality;note('Качество сохранено для следующих треков');break;
        case 'offline':{
            const before=(state.offline.readyIds||[]).join(','),mode=state.offline.mode;state.offline=message;
            if(state.mode==='downloads' && !state.loading && before!==(message.readyIds||[]).join(','))request(false);
            if(mode!==message.mode){if(message.mode==='offline'){state.homePersonal={};homeRequests.clear();}else homeData();if((state.section==='liked'||state.mode==='search') && !state.loading)request(false);}
            break;
        }
        case 'notice':note(message.message);break;
        case 'disliked':
            if(message.on){state.items.concat(state.queue).forEach(i=>{if(i.id===message.id)i.liked=false;});if(state.player.item && state.player.item.id===message.id)state.player.item.liked=false;note('Трек больше не рекомендуется');}break;
        case 'network':state.network=message.mode;state.networkError=message.error||'';note(message.error|| (message.mode==='wireguard'?'Подключение через WireGuard':'Прямое подключение'));break;
        case 'search_history':state.searchHistory=message.items||[];break;
        case 'liked':state.items.concat(state.queue).forEach(i=>{if(i.id===message.id)i.liked=message.on;});if(state.player.item && state.player.item.id===message.id)state.player.item.liked=message.on;break;
        case 'error':
            trace.record('failure',{command:message.cmd},{code:message.code});
            if(homeRequests.has(String(message.rid))){const key=homeRequests.get(String(message.rid));homeRequests.delete(String(message.rid));state.homePersonal[key]={error:message.code==='AUTH_INVALID'?'Войдите в аккаунт':'Не удалось загрузить. Нажмите повторно'};break;}
            if(String(message.rid||'').indexOf('home-personal:')===0)break;
            if(message.cmd==='browse'&&message.rid&&(!pending||String(message.rid)!==pending.rid))break;
            if(message.cmd==='wave'){
                state.waveStarting=false;
                if(!state.player.item)state.player=Object.assign({},state.player,{state:'error',error:message.message||'Не удалось включить волну'});
            }
            state.cacheClearing=false;
            if(message.rid && pending && String(message.rid)===pending.rid){const cached=pending.cached;state.retryAppend=!!pending.append&&!cached;pending=null;state.loading=false;if(cached)note('Коллекция из кэша. Не удалось обновить.');else state.error=message.message;}
            else note(message.message||'Ошибка приложения.');break;
        case 'cache':state.cacheBytes=message.usedBytes||0;if(message.cleared){state.cacheClearing=false;note('Буфер очищен');}break;
        case 'cover_error':{
            if(typeof message.id!=='string' || !coverPending.has(message.id))break;
            coverPending.delete(message.id);
            const failures=(coverFailures.get(message.id)||0)+1;coverFailures.set(message.id,failures);
            coverRetryAt.set(message.id,Date.now()+Math.min(45000,5000*Math.pow(3,failures-1)));
            coverScene='';if(ctx.log && ctx.log.warn)ctx.log.warn('cover request failed: '+String(message.code||'COVER').slice(0,40));
            covers(!visible);break;
        }
        case 'cover':{
            if(message.w!==240 || message.h!==240 || typeof message.id!=='string' || typeof message.rgba!=='string')return;
            const data=Buffer.from(message.rgba,'base64');if(data.length!==230400)return;
            coverPending.delete(message.id);coverFailures.delete(message.id);coverRetryAt.delete(message.id);coverScene='';
            if(state.covers[message.id] && state.covers[message.id].data.equals(data))break;
            const pinned=new Set(coverRows(!visible).map(row=>row.cover).filter(Boolean)),urls=Object.keys(state.covers);
            let pid=state.covers[message.id] && state.covers[message.id].pid;
            if(!pid){
                const occupied=new Set(urls.map(url=>state.covers[url].pid));
                // Leave the native picture budget unchanged: 31 covers, home and one player background.
                for(let slot=8;slot<39;slot++)if(!occupied.has(slot)){pid=slot;break;}
                if(!pid){
                    const victims=urls.filter(url=>!pinned.has(url)).sort((a,b)=>(coverUse.get(a)||0)-(coverUse.get(b)||0));
                    if(!victims.length)break;
                    const victim=victims[0];pid=state.covers[victim].pid;delete state.covers[victim];coverUse.delete(victim);
                }
            }
            coverUse.set(message.id,++coverSerial);
            Images.setImage(pid,240,240,data);state.covers[message.id]={pid:pid,data:data};widget.update();break;
        }
        }
        hud.update();holdBackground();dirty=true;
    }
    const link=new Connection(ctx.log,receive,(event,fields,error)=>trace.record(event,fields,error));
    const reportControl=text=>{if(state.connected)link.send({cmd:'controls_report',text:String(text).slice(0,160)});};
    function publishHud(rendererReady){
        const on=typeof rendererReady==='boolean'?rendererReady:!!(hud && hud.status && hud.status().available);
        const inputReady=on && rotaryReady;
        if(hudInputReady && !inputReady)hudInputEpoch++;
        hudInputReady=inputReady;
        if(state.connected)link.send({cmd:'hud_renderer',available:inputReady});
    }
    hud=HUD.attach(state,{notice:note,report:reportControl,availability:publishHud,eligible:()=>state.hudGate && rotaryReady});
    const knurl=Knurl.watch(ctx,()=>state.hudGate && hud.status().available && state.connected && state.player.item && state.player.state==='playing' &&
        state.player.item.id+':'+state.player.generation+':'+state.queueRevision+':hud:'+hudInputEpoch,
        delta=>hud.turn(delta),
        ()=>hud.confirm(selected=>send(Object.assign({cmd:'hud_select'},selected))),
        reportControl,{availability:on=>{rotaryReady=on;if(!on)hud.hide();publishHud();}});
    const wheel=Wheel.watch(ctx,()=>!state.player.serviceControls && state.connected && state.player.item && (state.player.state==='playing'||state.player.controlsReady===true) &&
        state.player.item.id+':'+state.player.generation,
        (cmd,owner)=>{const generation=Number(String(owner).slice(String(owner).lastIndexOf(':')+1));if(Number.isInteger(generation))send({cmd:cmd,origin:'wheel',generation:generation});},
        reportControl);
    function coverRows(widgetOnly,visibleOnly){
        const rows=state.player.item?[state.player.item]:[];
        if(!widgetOnly && ['home','player','profile','settings','offlineSettings'].indexOf(state.mode)<0){
            const list=state.mode==='queue'?state.queue:state.items,count=visibleCount();
            rows.push.apply(rows,list.slice(state.offset,state.offset+count*(visibleOnly?1:2)));
        }
        if(!widgetOnly && state.mode==='home'){Object.keys(state.homePersonal).forEach(key=>{const row=state.homePersonal[key];if(row.item)rows.push(row.item);});}
        if(!widgetOnly && state.mode==='container' && state.containerItem)rows.push(state.containerItem);
        if(state.player.item && state.queue.length && (!visibleOnly||widgetOnly||state.mode==='player')){
            const at=state.player.index,index=state.queue[at] && state.queue[at].id===state.player.item.id?at:state.queue.findIndex(item=>item.id===state.player.item.id);
            if(index>=0){rows.push.apply(rows,state.queue.slice(index+1,index+5));if(index>0&&!visibleOnly)rows.push(state.queue[index-1]);}
        }
        return rows;
    }
    function covers(widgetOnly){
        // A home-screen widget can stay active while the app page is open.
        // Its updates must share the visible page's requests and retry timer.
        widgetOnly=widgetOnly && !visible;
        clearTimeout(coverTimer);coverTimer=null;
        if(closed || !state.connected || (!visible && !(ctx.widget && ctx.widget.active())))return;
        const now=Date.now(),rows=coverRows(widgetOnly),wanted=new Set(rows.map(row=>row.cover).filter(Boolean));
        const visibleRows=coverRows(widgetOnly,true),immediate=new Set(visibleRows.map(row=>row.cover).filter(Boolean)),visibleReady=visibleRows.every(row=>!row.cover||state.covers[row.cover]);
        coverPending.forEach((at,url)=>{
            if(!wanted.has(url)){coverPending.delete(url);return;}
            if(now-at>=45000){coverPending.delete(url);coverFailures.set(url,(coverFailures.get(url)||0)+1);coverRetryAt.set(url,now+5000);}
        });
        wanted.forEach(url=>{if(state.covers[url])coverUse.set(url,++coverSerial);});
        while(coverFailures.size>128){const url=coverFailures.keys().next().value;coverFailures.delete(url);coverRetryAt.delete(url);}
        rows.forEach(row=>{
            const url=row.cover;if(!url || state.covers[url] || coverPending.has(url) || coverPending.size>=4 || (coverRetryAt.get(url)||0)>now)return;
            if(!immediate.has(url)&&!visibleReady)return;
            coverPending.set(url,now);send({cmd:'cover',url:url,id:url,priority:state.player.item && url===state.player.item.cover?'current':'visible'});
        });
        const dueTimes=Array.from(coverPending.values()).map(at=>at+45000);
        rows.forEach(row=>{if(row.cover && !state.covers[row.cover] && !coverPending.has(row.cover) && (coverRetryAt.get(row.cover)||0)>now)dueTimes.push(coverRetryAt.get(row.cover));});
        if(dueTimes.length){
            const due=Math.min.apply(null,dueTimes);
            coverTimer=setTimeout(()=>{coverTimer=null;covers(!visible);},Math.max(1000,due-now));if(coverTimer.unref)coverTimer.unref();
        }
    }
    function logical(sx,sy){const place=ctx.display && ctx.display.place||{};return {x:(sx-(place.ox||0))/(place.scale||1),y:(sy-(place.oy||0))/(place.scale||1)};}
    if(ctx.onPageFocus)ctx.onPageFocus(key=>{
        if(state.focus!==key)state.scrubMs=null;
        state.focus=key||'';
        dirty=true;
    });
    if(ctx.onHostBack)ctx.onHostBack(()=>{
        if(state.scrubMs===null){back();return;}
        state.scrubMs=null;gesture=null;clearTimeout(scrubTimer);dirty=true;
    });
    if(ctx.onBack)ctx.onBack(()=>{
        if(state.scrubMs===null)return false;
        state.scrubMs=null;gesture=null;clearTimeout(scrubTimer);dirty=true;return true;
    });
    if(ctx.onSwipe)ctx.onSwipe(delta=>{if(['home','player','profile','settings','offlineSettings'].indexOf(state.mode)>=0)return false;move(delta>0?1:-1);return true;});
    if(ctx.onLayout)ctx.onLayout(()=>{gesture=null;state.scrubMs=null;focusNext=state.focus;dirty=true;});
    if(ctx.onTouch)ctx.onTouch((phase,sx,sy)=>{
        if(state.menu){
            if(gesture){if(phase===3){gesture=null;cancelHolds();}return true;}
            return false;
        }
        const p=logical(sx,sy),box=state.mode==='player'?View.seekBox(state):View.listBox(state);
        if(phase===1){
            if(state.mode==='player' && state.player.item && p.x>=box.x && p.x<=box.x+box.w && p.y>=box.y && p.y<=box.y+box.h)gesture={kind:'seek',x:p.x};
            else {
                const target=last && last.targets && last.targets.find(t=>p.x>=t.x && p.x<t.x+t.w && p.y>=t.y && p.y<t.y+t.h);
                if(!target||!/^row:\d+$/.test(target.key))return false;
                gesture={kind:'list',x:p.x,y:p.y,offset:state.offset,moved:false,target:target,mode:state.mode,
                    row:(state.mode==='queue'?state.queue:state.items)[Number(target.key.slice(4))]};
                if(target.hold)target.hold(true,true);
            }
        }
        if(!gesture)return false;
        if(gesture.kind==='seek'){
            state.scrubMs=Math.round(Math.max(0,Math.min(1,(p.x-box.x)/box.w))*(state.player.total||0));dirty=true;
            if(phase===3){const ms=state.scrubMs;gesture=null;state.scrubMs=null;seek(ms);}
            return true;
        }else{
            const dy=p.y-gesture.y;
            if(!gesture.moved && Math.abs(p.x-gesture.x)>40 && Math.abs(p.x-gesture.x)>Math.abs(dy)){
                gesture.moved=true;gesture.horizontal=true;cancelHolds();
            }
            if(Math.abs(dy)>40&&!gesture.moved){gesture.moved=true;cancelHolds();}
            if(gesture.moved&&!gesture.horizontal){const items=state.mode==='queue'?state.queue:state.items;state.offset=Math.max(0,Math.min(Math.max(0,items.length-box.count),gesture.offset-Math.round(dy/box.row)));focus('row:'+state.offset);if(state.more&&!state.loading&&state.offset+box.count>=items.length-2)request(true);}
            if(phase===3){
                const g=gesture,t=g.target;gesture=null;
                const current=(state.mode==='queue'?state.queue:state.items)[Number(t.key.slice(4))];
                const tap=!g.moved && g.mode===state.mode && g.row===current && p.x>=t.x&&p.x<t.x+t.w&&p.y>=t.y&&p.y<t.y+t.h;
                if(t.hold)t.hold(false,tap);else if(tap)t.run();
            }
            dirty=true;
        }
        return true;
    });
    const bar={BTN_FIND:search,BTN_PLAY:actions.toggle,BTN_PREV:actions.previous,BTN_NEXT:actions.next,BTN_HOME:()=>nav('home')};
    Object.keys(bar).forEach(id=>{
        ctx.ui.onClick(id,()=>{if(!ctx.display || !ctx.display.hmiBarHidden)bar[id]();});
        if(ctx.hideButton)ctx.hideButton(id,true);
    });
    if(ctx.ui.onVisible)ctx.ui.onVisible((name,on)=>{if(name==='VIEW'){
        visible=on!==false;trace.record('view',{visible});if(!visible)cancelHolds();
    }gesture=null;state.scrubMs=null;animationAt=0;coverScene='';dirty=true;});
    // Only the player screen draws this image. One texture can serve the
    // currently displayed cover, including after a replacement at the same URL.
    let backdropFor=null,backdropWeights=null;
    function prepareBackdrop(){
        const url=state.player.item&&state.player.item.cover,cover=url&&state.covers[url];
        if(state.mode!=='player'||!cover||cover.backdropPid)return;
        const data=cover.data;
        let r=0,g=0,b=0,count=0;
        for(let n=0;n<data.length;n+=16*4){r+=data[n];g+=data[n+1];b+=data[n+2];count++;}
        const hex=(scale,add)=>'#'+[r,g,b].map(v=>Math.max(0,Math.min(255,Math.round(v/count*scale+add))).toString(16).padStart(2,'0')).join('');
        const ambient=Buffer.alloc(128*128*4),average=[r/count,g/count,b/count],base=[11,12,18];
        // Spatial falloff is identical for every track; keep double precision
        // so rounding each output channel produces the same RGBA pixels.
        if(!backdropWeights){
            backdropWeights=new Float64Array(128*128);
            for(let y=0;y<128;y++)for(let x=0;x<128;x++){
                const d=Math.pow((x/127-.25)*1.3,2)+Math.pow(y/127-.5,2);
                backdropWeights[y*128+x]=Math.exp(-d/.22)*.28;
            }
        }
        for(let i=0;i<backdropWeights.length;i++){
            const mix=backdropWeights[i],at=i*4;
            for(let c=0;c<3;c++)ambient[at+c]=Math.round(base[c]*(1-mix)+average[c]*mix);ambient[at+3]=255;
        }
        Images.setImage(108,128,128,ambient);
        if(backdropFor!==null&&state.covers[backdropFor])delete state.covers[backdropFor].backdropPid;
        cover.backdropPid=108;cover.palette={dark:hex(.22,12),light:hex(.65,48)};backdropFor=url;
    }
    function drawFrame(){
        syncNavigation();
        const now=Date.now();
        if(!visible)return last;
        const display=ctx.display,active=display && (!display.active || display.active('VIEW'));
        const vp=View.viewport(active && display.place);
        if(!state.viewport || state.viewport.w!==vp.w || state.viewport.h!==vp.h || state.viewport.touchLeft!==vp.touchLeft){state.viewport=vp;dirty=true;}
        const moving=parked.moving();if(state.moving!==moving){state.moving=moving;dirty=true;}
        const nativeImages=!!(active && display.gpu && display.gpu.native && display.gpu.ready!==false && !display.blocked);
        if(state.nativeImages!==nativeImages){state.nativeImages=nativeImages;dirty=true;}
        const nextScene=state.mode+'|'+(state.player.item && state.player.item.id)+'|'+!!state.menu;
        if(scene!==nextScene){scene=nextScene;transitionAt=now;dirty=true;}
        const staticPage=state.mode==='settings'||state.mode==='offlineSettings'||state.mode==='profile';
        const animate=!staticPage && (state.player.state==='playing'||state.player.state==='loading'||state.waveStarting||state.loading) && !!(ctx.display && ctx.display.gpu && ctx.display.gpu.native) && (!ctx.display.active || ctx.display.active('VIEW'));
        if(animate && now-animationAt>=100){animationAt=now;state.phase+=.15;state.transition=Math.min(1,(now-transitionAt)/240);dirty=true;}
        else if(!animate)state.transition=1;
        if(state.volume.until && now>state.volume.until){state.volume.until=0;dirty=true;}
        if(state.notice && now>noticeUntil){state.notice='';dirty=true;}
        if(pending && now-pending.at>40000){const cached=pending.cached;state.retryAppend=!!pending.append&&!cached;pending=null;state.loading=false;if(cached)note('Коллекция из кэша. Не удалось обновить.');else state.error='Яндекс не ответил. Повторите запрос.';dirty=true;}
        if(state.connected && state.auth.state==='waiting' && now-authPoll>=5000){authPoll=now;send({cmd:'auth_poll'});}
        if(state.auth.expires_at && now>=state.auth.expires_at && state.auth.state==='waiting'){state.auth={state:'expired',error:'Код входа истёк. Запроси новый.'};dirty=true;}
        const minute=Math.floor(now/60000);
        if(minute!==clockMinute){clockMinute=minute;state.clockMinute=minute;dirty=true;}
        if(now-clockAt>1000){clockAt=now;if(state.mode==='profile')dirty=true;}
        const nextCovers=state.mode+'|'+state.offset+'|'+state.items.length+'|'+(state.player.item && state.player.item.cover);
        if(coverScene!==nextCovers){coverScene=nextCovers;covers(false);}
        if(dirty || !last){
            const list=state.mode==='queue'?state.queue:state.items;
            const wanted=/^row:(\d+)$/.exec(focusNext||'');
            if(wanted && list.length){
                const row=Math.min(+wanted[1],list.length-1);
                state.offset=Math.max(0,Math.min(row,Math.max(state.offset,row-visibleCount()+1),list.length-visibleCount()));
            }
            prepareBackdrop();dirty=false;last=View.draw(ctx.canvas(vp.w,vp.h),state,actions);
        }
        const shown=ctx.ui.image('VIEW_GFX',last);
        if(last.own && ctx.focus && last.targets.length){
            const key=focusNext||state.focus;
            const exists=last.targets.some(t=>t.key===key);
            if(focusNext || (key && !exists)){
                const preferred=state.menu?'menu:close':state.mode==='player'?'player:toggle':state.mode==='settings'?'quality:nq':'nav:home';
                focusNext=null;ctx.focus(exists?key:last.targets.some(t=>t.key===preferred)?preferred:last.targets[0].key);
            }
        }
        return shown;
    }
    ctx.loop('VIEW',4,drawFrame);
    link.connect();
    return {state:state,actions:actions,receive:receive,close:()=>{if(!closed && state.connected)link.send({cmd:'release_audio'});closed=true;trace.close();memory.close();restoreTheme();clearTimeout(coverTimer);clearTimeout(scrubTimer);clearTimeout(authRedirect);cancelHolds();if(state.menu)closeMenu();knurl.close();hud.close();wheel.close();widget.close();volume.close();link.close();if(ctx.background)ctx.background('music',false);},back:back};
}
module.exports={start:start};
mgu.run({start:start});
