'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const ClusterRender=require('./cluster_render_client').ClusterRender;
const helpers=require('./cluster_render_text');
const ACCENT=[1,.85,.36,1],WHITE=[.78,.8,.83,1],DIM=[.65,.7,.75,1];
const MAX_GLYPHS=96,FRAME_MS=32;
function attach(state,options){
    const o=options||{},cr=o.client||new ClusterRender('maga_yamusic',o.socket);
    const later=o.setTimeout||setTimeout,cancel=o.clearTimeout||clearTimeout;
    let closed=false,ready=false,prepared=false,blocked=false,available=false,opened=false,selected=-1,owner=null;
    let timer=null,pending=null,pendingTimer=null,font=null,fontRef=0,anchor=null,lines=[],needed=[];
    let width=0,height=0,view='',viewKey='',drawnIndex=-1,frameTimer=null,presented=false,lastWarning=0;
    const shown=new Set();
    function scope(){
        const p=state.player;
        return state.connected && p && p.state==='playing' && p.item && Number.isInteger(p.generation)?
            JSON.stringify([p.item.id,p.generation,state.queueRevision||0]):null;
    }
    function eligible(){return !!scope() && (!o.eligible || o.eligible());}
    function report(text){if(o.report)o.report('HUD: '+text);}
    function availability(){
        const on=!closed && ready && prepared && !blocked && !!fontRef && !!(anchor && anchor.ref);
        if(on!==available){available=on;if(o.availability)o.availability(on);}
    }
    function cancelPending(){cancel(pendingTimer);pendingTimer=null;pending=null;}
    function dropView(){
        lines.forEach(line=>{shown.delete(line.ref);line.drop();});lines=[];needed=[];
        view='';viewKey='';drawnIndex=-1;
    }
    function cancelFrame(){cancel(frameTimer);frameTimer=null;}
    function closeQueue(){
        opened=false;selected=-1;owner=null;presented=false;cancel(timer);timer=null;cancelFrame();cancelPending();
    }
    function fit(value,w,h){
        // The bundled bitmap font has zero kerning. Stop reading metadata as
        // soon as another character would exceed the width or the layer limit.
        const limit=w*font.lineHeight/h,chars=[];
        let widthUsed=0;
        for(const raw of String(value||'')){
            let char=raw;
            if(/[\x00-\x1f\x7f]/.test(char))char=' ';
            else if(!font.glyphs.has(char.codePointAt(0)))char='?';
            const advance=font.glyphs.get(char.codePointAt(0)).advance;
            if(chars.length===MAX_GLYPHS || widthUsed+advance>limit){
                const ellipsisWidth=font.glyphs.get(0x2026).advance;
                while(chars.length && (chars.length===MAX_GLYPHS || widthUsed+ellipsisWidth>limit)){
                    widthUsed-=font.glyphs.get(chars.pop().codePointAt(0)).advance;
                }
                return ellipsisWidth<=limit?chars.join('')+'…':'';
            }
            chars.push(char);widthUsed+=advance;
        }
        return chars.join('');
    }
    function candidate(){
        const item=(state.queue||[])[selected];
        return opened && eligible() && owner===scope() && item && typeof item.id==='string'?
            {index:selected,id:item.id,generation:state.player.generation,revision:state.queueRevision||0}:null;
    }
    function selection(){
        const value=candidate();
        return value && available && drawnIndex===selected && view==='queue' && needed.length && needed.every(ref=>shown.has(ref))?value:null;
    }
    function flush(){
        if(!pending)return;
        const value=selection(),waiting=pending;
        if(!value || waiting.view!==viewKey || waiting.owner!==scope() || waiting.id!==value.id || waiting.index!==value.index)return;
        cancelPending();closeQueue();render();
        waiting.callback(value); // The daemon still validates generation/revision/id/native route.
    }
    function render(){
        if(opened && (!eligible() || owner!==scope()))closeQueue();
        if(!opened || closed || !ready || !fontRef){if(view)dropView();return;}
        if(blocked || frameTimer!==null)return;
        const queue=state.queue||[],playingIndex=state.player.index;
        const key=JSON.stringify([owner,selected,playingIndex,queue.length,
            queue.slice(Math.max(0,selected-1),selected+2).map(row=>[row.id,row.title,row.artist])]);
        if(key===viewKey)return;
        cancelPending();const previous=lines;lines=[];needed=[];view='queue';viewKey=key;drawnIndex=selected;
        // The HUD scene extends beyond the part projected onto the glass.
        // Keep the list in its centre, above the stock speed/sign area.
        const s=Math.min(width/800,height/480),w=Math.max(1,Math.round(440*s)),x=Math.round((width-w)/2),top=Math.round(height*145/480);
        const small=s<.7,paneH=Math.round(160*s),headH=small?(Math.round(140*s)<40?0:Math.max(6,Math.round(16*s))):Math.round(16*s);
        function line(y,h,text,color,required){
            const lh=Math.max(1,Math.round(h)),textValue=fit(text,w,lh);
            if(!textValue)return;
            // Confirmations always need fresh refs for the chosen track.
            // Keep identical decorative text (including the footer) on screen.
            const stable=required?null:JSON.stringify([y,lh,textValue,color]);
            const retained=stable && previous.find(label=>label.stable===stable);
            if(retained){lines.push(retained);return;}
            const label=new helpers.Text(cr,font,fontRef,{target:'hud',klass:'overlay',z:45,
                x:x,y:top+Math.round(y),w:w,h:lh,size:lh,text:textValue,color:color,
                visible:true,yield:1,preload:cr.preload?1:0,maxGlyphs:MAX_GLYPHS});
            label.stable=stable;lines.push(label);if(required)needed.push(label.ref);
        }
        if(headH)line(0,headH,'ЯDrive · '+(selected+1)+' / '+queue.length,DIM,true);
        const titleH=small?Math.floor((paneH-(headH?headH+1:0)-2)/3):24*s;
        for(let row=0;row<3;row++){
            const index=selected+row-1,entry=queue[index],active=row===1;
            if(!entry)continue;
            const y=small?(headH?headH+1:0)+row*(titleH+1):(19+row*42)*s;
            line(y,titleH,(index===playingIndex?'▶ ':'')+(entry.title||'Без названия'),active?ACCENT:WHITE,active);
            if(!small)line((44+row*42)*s,14*s,entry.artist,DIM,active);
        }
        if(!small)line(146*s,14*s,'Нажмите колёсико для выбора',DIM,false);
        previous.forEach(line=>{if(lines.indexOf(line)<0){shown.delete(line.ref);line.drop();}});
        if(lines.some(line=>!line.ref)){ready=false;availability();closeQueue();dropView();report('text allocation failed');}
    }
    function hide(){closeQueue();render();}
    function turn(delta){
        if(closed || !eligible() || !Number.isInteger(delta) || delta===0 || Math.abs(delta)>5 || !(state.queue||[]).length)return false;
        if(!available){
            if(o.notice && Date.now()-lastWarning>8000){lastWarning=Date.now();o.notice('Проекция сейчас недоступна');}
            return false;
        }
        cancelPending();
        if(opened && owner!==scope())hide();
        if(!opened){
            opened=true;owner=scope();
            const found=state.queue.findIndex(row=>row.id===state.player.item.id);
            selected=found>=0?found:Math.max(0,Math.min(state.queue.length-1,state.player.index||0));
        }
        selected=Math.max(0,Math.min(state.queue.length-1,selected+delta)); // Synchronous preview.
        cancel(timer);timer=later(hide,o.timeoutMs||6000);if(timer && timer.unref)timer.unref();
        if(!view)render();
        else if(selected!==drawnIndex && frameTimer===null){
            // A fixed deadline keeps a continuous turn responsive.
            frameTimer=later(()=>{frameTimer=null;render();},FRAME_MS);
            if(frameTimer && frameTimer.unref)frameTimer.unref();
        }
        return true;
    }
    function confirm(callback){
        if(!opened || !eligible() || !available || typeof callback!=='function'){cancelPending();return false;}
        cancelFrame();render();
        const value=candidate();if(!value || !available)return false;
        cancelPending();pending={owner:scope(),view:viewKey,index:value.index,id:value.id,callback:callback};
        pendingTimer=later(cancelPending,Math.min(1000,o.confirmMs||500));if(pendingTimer && pendingTimer.unref)pendingTimer.unref();
        flush();return true;
    }
    function build(){
        if(closed)return;
        ready=false;prepared=false;blocked=false;closeQueue();dropView();shown.clear();
        if(anchor){anchor.drop();anchor=null;}if(fontRef){cr.drop(fontRef);fontRef=0;}
        const match=/(?:^|,)hud:(\d+)x(\d+)(?:,|$)/.exec(cr.targets||'');
        if(!cr.texts || !match || Number(match[1])<160 || Number(match[2])<100){
            availability();report('renderer has no supported HUD text target');return;
        }
        width=Number(match[1]);height=Number(match[2]);
        if(!font){
            const data=require('./hud_font'),pixels=Buffer.from(data.data,'base64');
            font=helpers.Font.fromGlyphs(data.line,data.glyphs.map(g=>({code:g[0],w:g[1],h:g[2],left:g[3],top:g[4],advance:g[5],pixels:pixels.slice(g[6],g[6]+g[7])})));
        }
        fontRef=font.asset(cr,'hud');
        anchor=new helpers.Text(cr,font,fontRef,{target:'hud',klass:'overlay',x:0,y:0,w:1,h:1,
            visible:false,yield:1,preload:cr.preload?1:0,text:' ',maxGlyphs:1});
        ready=!!fontRef && !!anchor.ref;availability();
        report('renderer ready hud:'+width+'x'+height+' preload='+(cr.preload?1:0));
    }
    cr.on('ready',build);
    cr.on('layer',(ref,phase)=>{
        if(blocked || !lines.some(line=>line.ref===ref))return;
        if(phase==='shown'){
            shown.add(ref);prepared=true;availability();
            if(needed.length && needed.every(id=>shown.has(id)))presented=true;
        }
        else{const wasShown=shown.delete(ref);if(needed.indexOf(ref)>=0 && ((wasShown && presented) || ['suspended','hidden','error'].indexOf(phase)>=0))cancelPending();}
        flush();
    });
    cr.on('disconnected',()=>{
        ready=false;prepared=false;blocked=true;closeQueue();dropView();shown.clear();availability();
    });
    cr.on('refused',op=>{
        ready=false;prepared=false;closeQueue();dropView();shown.clear();availability();report('renderer refused '+String(op).slice(0,40));
    });
    cr.on('target',(target,phase,holder,reason,guideDisabled,disabled)=>{
        if(target!=='hud')return; // Targets never confer readiness on each other.
        if(phase==='loaded' || phase==='shown')prepared=true;
        const known=['shown','loaded','loading','idle','lingering','acquiring','waiting','parked'].indexOf(phase)>=0;
        const hard=!!disabled || !known || holder==='foreign';
        const recovered=phase==='loaded' || phase==='shown';
        const wasBlocked=blocked;
        // An unnamed initial acquisition is normal. After a stock takeover
        // wait for positive readiness before accepting wheel input again.
        const lostPresentation=presented && ['acquiring','loading','waiting','idle'].indexOf(phase)>=0;
        blocked=hard || holder==='stock' || phase==='parked' || lostPresentation || (wasBlocked && !recovered);
        if(hard)closeQueue();
        if(blocked){
            cancelFrame();cancelPending();shown.clear();
            // The visible request yields to stock. Retaining it lets the
            // renderer re-offer the same queue until its existing timeout.
            presented=false;viewKey='';
        }else if(phase!=='shown' && phase!=='lingering'){
            shown.clear();
        }
        availability();render();
    });
    cr.connect();
    return {turn:turn,confirm:confirm,selection:selection,update:render,hide:hide,
        status:()=>({available:available,ready:ready,prepared:prepared && !!(fontRef && anchor && anchor.ref),
            open:opened,index:selected,view:view,shown:!!selection()}),
        close:()=>{closed=true;ready=false;prepared=false;closeQueue();dropView();shown.clear();availability();if(anchor)anchor.drop();if(fontRef)cr.drop(fontRef);cr.close();}};
}
module.exports={attach:attach};
