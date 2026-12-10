'use strict';
const assert=require('assert'),HUD=require('../apps/maga_yamusic/hud'),H=require('./test_hud');
const font=require('../apps/maga_yamusic/hud_font'),glyphs=new Map(font.glyphs.map(g=>[g[0],g]));
function layout(w,h){
    const state=H.state(),client=H.client('hud:'+w+'x'+h),time=H.clock();
    state.queue.forEach(row=>{row.title='Очень длинное название песни '.repeat(30);row.artist='Исполнитель '.repeat(30);});
    const hud=HUD.attach(state,{client:client.cr,setTimeout:time.later,clearTimeout:time.cancel});
    assert(hud.turn(1));
    // Independent reference: the Redline author's G21 glass test pattern,
    // excluding the stock speed/sign area. Not a calibration of the user's car.
    const safe={left:w*120/800,right:w*680/800,top:h*120/480,bottom:h*325/480};
    const layers=Array.from(client.cr.layers.values()).filter(l=>l.kind==='text' && l.opts.visible);
    let ink=0;
    for(const layer of layers){
        const o=layer.opts,size=o.size||o.h,scale=size/font.line;let pen=0;
        assert(o.x>=safe.left && o.x+o.w<=safe.right && o.y>=safe.top && o.y+o.h<=safe.bottom,'list outside the central projection region');
        for(const char of layer.text){
            const g=glyphs.get(char.codePointAt(0));assert(g);
            if(g[1] && g[2]){
                const left=Math.max(o.x,o.x+(pen+g[3])*scale),right=Math.min(o.x+o.w,o.x+(pen+g[3]+g[1])*scale);
                const top=Math.max(o.y,o.y+g[4]*scale),bottom=Math.min(o.y+o.h,o.y+(g[4]+g[2])*scale);
                if(right>left && bottom>top){assert(left>=safe.left && right<=safe.right && top>=safe.top && bottom<=safe.bottom,'glyph ink clipped by the glass region');ink++;}
            }
            pen+=g[5];
        }
    }
    assert(ink>20);
    const titles=layers.filter(l=>l.text.indexOf('Очень')>=0);
    assert.strictEqual(titles.length,3,'selected song and both neighbours fit');
    assert(titles.every(l=>l.opts.h>=8),'small target titles must not shrink to one-pixel glyphs');
    if(w===800 && h===480){
        assert(layers.every(l=>l.opts.x===180 && l.opts.w===440));
        assert.strictEqual(Math.min.apply(null,layers.map(l=>l.opts.y)),145);
        assert.strictEqual(Math.max.apply(null,layers.map(l=>l.opts.y+l.opts.h)),305);
        assert(titles.every(l=>l.opts.h===24));
        const artists=layers.filter(l=>l.text.indexOf('Исполнитель')===0);
        assert.strictEqual(artists.length,3);assert(artists.every(l=>l.opts.h===14));
    }
    if(w===353)assert(titles.every(l=>l.opts.h>=16));
    hud.close();
}
layout(800,480);layout(353,203);layout(160,100);layout(800,240);layout(1600,960);
console.log('PASS: 440x160 HUD list, 24px titles and 14px artists, central projection bounds, actual bitmap glyph extents, long-text ellipsis and readable titles on small targets');
