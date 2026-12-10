'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Static, event-driven RHMI home-screen widget. No frame animation or audio hold.
const Canvas=require('./kit/canvas').Canvas;
function fit(cv,text,size,width){const value=Array.from(String(text||''));while(value.length && cv.textWidth(value.join(''),size,{literal:true})>width)value.pop();return value.join('');}
function draw(state,big){
    const cv=new Canvas(384,256),p=state.player||{},item=p.item,cover=item && state.covers[item.cover];
    cv.gradientRect(0,0,384,256,[[0,'#29232f'],[1,'#0b0c12']]);
    if(cover && cover.data){cv.drawImage(cover.data,240,240,big?0:44,big?0:80,big?384:100,big?384:100);if(big)cv.fillRect(0,0,384,256,'#11121dbb');}
    // The BMW template crops/fades the edges; keep content inside 9%/17%.
    cv.text('ЯDrive',44,61,22,'#ffdb63',{literal:true});
    const x=big?44:160,w=big?296:180;
    cv.text(fit(cv,item?item.title:'Моя волна',big?27:22,w),x,big?126:112,big?27:22,'#ffffff',{literal:true});
    cv.text(fit(cv,item?item.artist:'Открой и слушай',big?19:17,w),x,big?162:145,big?19:17,'#d3cfe0',{literal:true});
    const status=state.volume&&state.volume.muted?'Звук выключен':p.state==='playing'?'Играет':p.state==='paused'?'На паузе':p.state==='loading'?'Загрузка…':'Открыть музыку';
    cv.roundRect(44,183,296,29,12,'#14141ed9');cv.circle(59,197,4,p.state==='playing'?'#f6d23a':'#9c9eab');
    cv.text(status,72,204,17,'#f7f5ef',{literal:true});
    cv.circle(314,197,20,'#f6d23a');
    if(p.state==='playing'){cv.roundRect(307,189,4,16,1,'#1c1d26');cv.roundRect(316,189,4,16,1,'#1c1d26');}
    else cv.quad([[309,188],[309,206],[322,197],[322,197]],'#1c1d26');
    return cv;
}
function attach(ctx,state,requestCover,onOpen){
    const widget=ctx.widget;if(!widget || !widget.onChange || !widget.loop)return {update:()=>{},close:()=>{}};
    let closed=false;
    const drawn=new Map();
    function update(){if(!closed&&widget.active())requestCover();}
    // Showing, resizing or replacing a native widget requires a fresh image.
    widget.onChange(()=>{drawn.clear();update();});
    if(widget.onTap && onOpen)widget.onTap(()=>{if(!closed)onOpen();});
    // kit/runtime/mgu.js routes the native widget action to the app entry point.
    widget.loop(1,instance=>{
        if(closed||!instance.visible)return null;
        const player=state.player||{},item=player.item,cover=item&&state.covers[item.cover];
        const title=item?item.title:'Моя волна',artist=item?item.artist:'Открой и слушай';
        const pixels=cover&&cover.data,muted=!!(state.volume&&state.volume.muted);
        const old=drawn.get(instance.spawnId);
        if(old&&old.big===instance.big&&old.state===player.state&&old.muted===muted&&
                old.title===title&&old.artist===artist&&old.pixels===pixels)return null;
        const image=draw(state,instance.big);
        drawn.set(instance.spawnId,{big:instance.big,state:player.state,muted,title,artist,pixels});
        return image;
    });
    return {update:update,close:()=>{closed=true;drawn.clear();}};
}
module.exports={draw:draw,attach:attach};
