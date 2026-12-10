'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
function create(state, send, redraw, focus, options) {
    const now = options && options.now || Date.now;
    let sequence = 0, pending = null, root = null;
    const fresh = (id, sort, parent) => ({
        id, sort, parent, items:[], count:0, offset:0, next:null,
        index:0, textPage:0, textPages:1, loading:false, error:''
    });
    function request(offset, last) {
        const pane = state.comments;
        if (!pane) return;
        const m = {cmd:'comments', id:pane.id, sort:pane.sort, parent:pane.parent, offset, requestId:++sequence};
        pending = {message:m, last:!!last, at:now()};
        pane.loading = true;
        pane.error = '';
        redraw();
        if (send(m) === false) fail('Нет связи со службой VDrive.');
    }
    function fail(text) {
        const pane = state.comments;
        if (!pane || !pending) return;
        pane.retryOffset = pending.message.offset;
        pane.retryLast = pending.last;
        pane.error = text;
        pane.loading = false;
        pending = null;
        redraw();
        focus('comments:retry');
    }
    function open() {
        const id = state.player && state.player.id;
        if (!id || state.mode !== 'player') return false;
        if (state.comments) return true;
        root = null;
        state.comments = fresh(id, 'desc', 0);
        focus('comments:close');
        if (Array.isArray(state.capabilities) && !state.capabilities.includes('comments')) {
            state.comments.unsupported = true;
            state.comments.error = 'Обновите службу VDrive для просмотра комментариев.';
            redraw();
        } else request(0);
        return true;
    }
    function close(reset) {
        if (!state.comments) return false;
        pending = null;
        state.comments = reset ? null : root;
        root = null;
        if (!reset) focus(state.comments ? 'comments:thread' : 'player:comments');
        redraw();
        return true;
    }
    function receive(m) {
        const pane = state.comments, expected = pending && pending.message;
        if (!pane || !expected || state.mode !== 'player' || state.player.id !== pane.id ||
            ['id','sort','parent','offset','requestId'].some(key => m[key] !== expected[key])) return;
        if (m.error || !Array.isArray(m.items)) return fail(String(m.error || 'VK вернул некорректный ответ.'));
        pane.items = m.items.slice(0, 10);
        pane.count = m.count;
        pane.offset = m.offset;
        pane.next = Number.isSafeInteger(m.next) && m.next > pane.offset ? m.next : null;
        pane.index = pending.last ? Math.max(0, pane.items.length - 1) : 0;
        pane.textPage = pending.last ? Number.MAX_SAFE_INTEGER : 0;
        pane.textPages = 1;
        pane.loading = false;
        pending = null;
        redraw();
        focus(pane.items.length ? 'comments:body' : 'comments:close');
    }
    function retry() {
        const pane = state.comments;
        if (pane && !pane.loading && Number.isSafeInteger(pane.retryOffset)) request(pane.retryOffset, pane.retryLast);
    }
    function move(delta) {
        const pane = state.comments;
        if (!pane || pane.loading || pane.error || !delta) return false;
        const d = Math.sign(delta);
        const page = pane.textPage + d;
        if (page >= 0 && page < pane.textPages) {
            pane.textPage = page;
        } else if (pane.index + d >= 0 && pane.index + d < pane.items.length) {
            pane.index += d;
            pane.textPage = d < 0 ? Number.MAX_SAFE_INTEGER : 0;
            pane.textPages = 1;
        } else if (d > 0 && pane.next !== null) {
            request(pane.next, false); return true;
        } else if (d < 0 && pane.offset > 0) {
            request(Math.max(0, pane.offset - 10), true); return true;
        } else return false;
        redraw();
        return true;
    }
    function turn(delta) {
        if (!move(delta)) focus('comments:close');
    }
    function select() {
        if (!thread()) focus('comments:close');
    }
    function sort() {
        const pane = state.comments;
        if (!pane || pane.parent) return;
        state.comments = fresh(pane.id, pane.sort === 'asc' ? 'desc' : 'asc', 0);
        request(0);
    }
    function thread() {
        const pane = state.comments;
        const row = pane && pane.items[pane.index];
        if (!row || pane.parent || pane.loading || pane.error || !row.replies) return false;
        root = pane;
        state.comments = fresh(pane.id, 'asc', row.id);
        focus('comments:close');
        request(0);
        return true;
    }
    function tick() {
        const pane = state.comments;
        if (!pane) return;
        if (!state.connected || state.mode !== 'player' || !state.player || pane.id !== state.player.id) close(true);
        else if (pending && now() - pending.at > 65000) fail('VK не ответил вовремя. Повторите запрос.');
    }
    return {open, close, receive, move, turn, select, thread, sort, retry, tick};
}
module.exports = { create };
