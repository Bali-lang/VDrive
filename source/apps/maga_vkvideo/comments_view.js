'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const TXT = {literal:true}, BOLD = {literal:true,font:'bold'};
const WHITE = '#f5f7fa', DIM = '#a4afbd', SKY = '#7cc4ff';
function draw(cv, state, actions, ui, x, y, w, h) {
    const pane = state.comments;
    if (!pane) return;
    const pad = 14, left = x + pad, inner = w - pad * 2;
    const btn = (key, label, bx, by, bw, run, extra) =>
        ui.button(cv, state, 'comments:' + key, label, bx, by, bw, run,
            Object.assign({size:19,h:52}, extra));
    cv.card(x,y,w,h,20,[[0,'#1b2431'],[1,'#0e141e']]);
    const title = pane.parent ? 'Ответы' : 'Комментарии';
    cv.text(ui.fit(cv,title + (pane.count ? ' · ' + pane.count : ''),25,inner - 135,BOLD),left,y+35,25,WHITE,BOLD);
    btn('close', pane.parent ? 'К ветке' : 'Закрыть', x+w-pad-116, y+5, 116, () => actions.close());
    if (!pane.parent && !pane.unsupported) {
        btn('sort',pane.sort === 'desc' ? 'Сначала новые' : 'Сначала старые',left,y+58,204,actions.sort);
    }
    const bodyY = y + (pane.parent ? 66 : 120), bottom = y+h-66;
    if (pane.loading || pane.error || !pane.items.length) {
        const msg = pane.error || (pane.loading ? 'Загрузка…' : pane.parent ? 'Ответов пока нет' : 'Комментариев пока нет');
        ui.block(cv,msg,left,bodyY+29,22,inner,pane.error ? '#ffc56b' : DIM,3,TXT,26);
        if (pane.error && Number.isSafeInteger(pane.retryOffset))
            btn('retry','Повторить',left,bottom,167,actions.retry);
        return;
    }
    const row = pane.items[pane.index], bodyH = bottom - bodyY - 5, bodyX = left + 10;
    cv.roundRect(left,bodyY,inner,bodyH,14,'#101722');
    if (state.focus === 'comments:body') cv.strokeRoundRect(left,bodyY,inner,bodyH,14,2,'#5fb2ff');
    const when = ui.published(row.date), who = row.author || 'VK';
    cv.circle(bodyX+16,bodyY+24,16,'#184878');
    cv.text(Array.from(who)[0].toUpperCase(),bodyX+16,bodyY+30,17,WHITE,{literal:true,font:'bold',align:'center'});
    cv.text(ui.fit(cv,who + (when ? ' · '+when : ''),20,inner-62,BOLD),bodyX+42,bodyY+31,20,SKY,BOLD);
    const lines = ui.wrap(cv,row.text,22,inner-24,TXT);
    const perPage = Math.max(1,Math.floor((bodyH-76)/26));
    pane.textPages = Math.max(1,Math.ceil(lines.length/perPage));
    pane.textPage = Math.min(pane.textPages-1,pane.textPage);
    lines.slice(pane.textPage*perPage,(pane.textPage+1)*perPage).forEach((line,i) => {
        cv.text(line,bodyX,bodyY+61+i*26,22,WHITE,TXT);
    });
    const ordinal = String(pane.offset + pane.index + 1);
    const meta = [ordinal + (pane.count ? ' из '+pane.count : '')];
    if (pane.textPages > 1) meta.push('стр. '+(pane.textPage+1)+'/'+pane.textPages);
    if (row.likes) meta.push('Нравится '+row.likes);
    cv.text(meta.join('  ·  '),bodyX,bodyY+bodyH-8,16,DIM,TXT);
    if (cv.own && cv.target)
        cv.target(left,bodyY,inner,bodyH,actions.select,'comments:body',14,actions.turn);
    const gap=8, side=96;
    btn('prev','Назад',left,bottom,side,() => actions.move(-1),
        {disabled:pane.textPage===0 && pane.index===0 && pane.offset===0});
    btn('next','Далее',left+inner-side,bottom,side,() => actions.move(1),
        {disabled:pane.textPage===pane.textPages-1 && pane.index===pane.items.length-1 && pane.next===null});
    if (row.replies && !pane.parent)
        btn('thread','Ответы · '+row.replies,left+side+gap,bottom,inner-2*(side+gap),actions.thread);
}
module.exports = {draw};
