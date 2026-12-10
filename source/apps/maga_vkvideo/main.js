'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const fs = require('fs');
const mgu = require('./kit/mgu');
const Parked = require('./kit/parked');
const Images = require('./kit/record');
const View = require('./view');
const skipInput = require('./skip-input');
const Volume = require('./volume');
const Connection = require('./connection').Connection;
const spell = require('./speller').spell;
const VIDEO = '/dev/shm/mgu-video-vkvideo0';
const ID = /^[A-Za-z0-9_-]{11}$/;
const FEEDS = ['home', 'search', 'subscriptions', 'library', 'channel'];
const PRIVATE = ['subscriptions', 'vk_history', 'watch_later', 'mine'];

mgu.run({
    start(ctx) {
        const selectedSource=require('./selected-source').watcher(ctx,()=>{if(state.connected)link.send({cmd:'background_source_changed'});},
            data=>{if(state.connected)link.send({cmd:'diagnostic_trace',kind:'source',data});});
        const ui = ctx.ui, settings = ctx.settings, log = ctx.log;
        const parked = Parked.watch(ctx, log, { strict: true });
        const quality = String(settings.get('quality') || 'auto');
        const state = { mode: 'home', feedWhich: 'home', libraryWhich: 'history', connected: false,
            loading: true, page: 0, offset: 0, query: '', items: [], next: '', error: '', retryCursor: '', thumbs: {},
            account: {}, auth: { state: 'unknown' }, positions: {}, favorites: {},
            player: { state: 'idle' }, elapsed: 0, total: 0, moving: true,
            allowVideoInMotion: settings.get('allowVideoInMotion') === true, motionAsk: false, catsMore: false,
            autoplay: settings.get('autoplay') !== false,
            videoFill: settings.get('videoFill') === true, scrubMs: null,
            videoVisible: false, fullscreen: false, controlsVisible: true, focus: 'nav:home', selectedId: null, notice: '', quality: /^(auto|360|480|720)$/.test(quality) ? quality : 'auto',
            cache: {}, detail: null, diagnosticReports:[], latestDiagnostic:null,
            messagePage: 0, version: ctx.spec && ctx.spec.version || '' };
        let dirty = true, imageSlot = 8, noticeTimer, pending = null, currentItem = null;
        let videoInode = null, videoMode = null, focusNext = null, last = null;
        let spelling = false, authGeneration = 0, requestId = 0, lastEndToken = null;
        const backStack = [];
        let authAt = 0, cacheAt = 0, lastClock = 0;
        let controlsUntil = 0, controlsPinned = false, revealTouch = false, touchDown = false, swipeDistance = 0;
        let noticeTouch = false, scrub = null, scrubGesture = false, knownPlayerId = null, viewportKey = '';
        let commentsGesture=null,commentsControlTouch=false;
        let focusIntent=0, pendingFocus=null;
        let warmTile=null, warmSince=0, warmSent=false;
        let appHidden = false, viewHidden = false, viewCovered = false, lastViewActive = false;
        let observedGpu = null, activeMixTicket = null, fullscreenRequested = false;
        let restorePlayerOnConnect = false;
        const thumbnailRequests = new Map(), saved = Object.create(null);
        const volume=Volume.watch(ctx,value=>{state.volume=value;dirty=true;},{now:()=>Date.now()});
        const comments=require('./comments').create(state,m=>link.send(m),()=>{dirty=true;},focus,{now:()=>Date.now()});

        function holdPlayback() {
            const p=state.player;
            const active=['preparing','playing','paused'].includes(p.state) ||
                state.autoplay && p.state==='ended' && typeof p.endToken==='string' && !!p.endToken;
            if(ctx.background)ctx.background('playing',state.connected && !!active);
        }

        function note(text) {
            state.notice = String(text || ''); dirty = true; clearTimeout(noticeTimer);
            noticeTimer = setTimeout(() => { state.notice = ''; dirty = true; }, 6500);
        }
        function diagnostic(value,update) {
            if(!value || typeof value.ref!=='string' || typeof value.details!=='string' || typeof value.message!=='string')return;
            if(value.clientRef){
                state.diagnosticReports=state.diagnosticReports.filter(r=>r.ref!==value.clientRef);
                if(state.detail && state.detail.diagnosticRef===value.clientRef)state.detail.diagnosticRef=value.ref;
                if(state.latestDiagnostic && state.latestDiagnostic.ref===value.clientRef)state.latestDiagnostic=value;
            }
            const at=state.diagnosticReports.findIndex(r=>r.ref===value.ref);
            if(at>=0)state.diagnosticReports[at]=value;
            else state.diagnosticReports=[value].concat(state.diagnosticReports).slice(0,8);
            if(!update || !state.latestDiagnostic || state.latestDiagnostic.ref===value.ref ||
                    String(value.at || '')>=String(state.latestDiagnostic.at || ''))state.latestDiagnostic=value;
            if(state.detail && state.detail.diagnosticRef===value.ref)state.detail.text=value.details;
            if(state.playErrorRef===value.ref){state.playError=value.message;state.playErrorDetails=value.details;}
            dirty=true;
        }
        function showDiagnostic(index) {
            index=Math.max(0,Math.min(state.diagnosticReports.length-1,index || 0));
            const r=state.diagnosticReports[index];
            state.detail={title:'Журнал ошибок'+(r?' · '+(index+1)+' / '+state.diagnosticReports.length:''),
                text:r?r.details:'Сохранённых ошибок пока нет.',page:0,returnFocus:state.focus,
                diagnosticJournal:true,diagnosticIndex:index,diagnosticRef:r && r.ref};
            focus('detail:close');
        }
        let clientFailureAt=0,clientFailureKey='',clientFailureSerial=0;
        const pendingClientFailures=[];
        function clientFailure(code,error){
            const message=String(error && error.message || error || 'Ошибка интерфейса'),now=Date.now(),key=code+message;
            if(key===clientFailureKey && now-clientFailureAt<30000)return;
            clientFailureKey=key;clientFailureAt=now;
            const r={ref:'ui-'+now.toString(36)+'-'+(++clientFailureSerial),at:'',code,scope:'client',
                message:'['+code+'] '+(code==='UI_TIMEOUT'?message:'Ошибка интерфейса'),
                details:'['+code+'] '+(code==='UI_TIMEOUT'?message:'Ошибка интерфейса. Подробности переданы в журнал службы.')};
            diagnostic(r,false);note(r.message);
            const packet={cmd:'diagnostic_client',code,clientRef:r.ref,message:String(error && error.stack || message).slice(0,3000)};
            if(typeof link.queueFault==='function')link.queueFault(packet);
            else if(state.connected)link.send(packet);
            else {if(pendingClientFailures.length>=4)pendingClientFailures.shift();pendingClientFailures.push(packet);}
        }
        function syncNavigation(){
            if(!ctx.navigationDepth)return;
            const home=state.mode==='home' && state.feedWhich==='home';
            const first=backStack[0],root=first && first.mode==='home' && first.feedWhich==='home';
            ctx.navigationDepth((home?0:backStack.length+(root?0:1)) + Number(!!state.detail) +
                Number(!!state.comments) + Number(!!(state.comments && state.comments.parent)) +
                Number(!!state.motionAsk) + Number(!!fullscreenRequested));
        }
        function focus(key) {
            syncNavigation();
            state.focus = key; if (key && key.indexOf('video:') === 0) state.selectedId = key.slice(6);
            followTile(key);
            focusNext = key; dirty = true;
        }
        function browsing() { return FEEDS.indexOf(state.mode) >= 0; }
        function carousel() { return state.mode === 'home' || state.mode === 'search'; }
        function firstTile() { return carousel() ? state.offset : state.page * 4; }
        function appendNearEnd(index) {
            if (carousel() && state.next && !state.loading && !state.error && index >= state.items.length - 3)
                request(true, state.next);
        }
        function followTile(key, how) {
            if (!carousel() || state.detail) return;
            if (key === 'feed:more') {
                state.offset = Math.max(0, state.items.length - 3); dirty = true;
                appendNearEnd(state.items.length); return;
            }
            const index = state.items.findIndex(item => key === 'video:' + item.id);
            if (index < 0) return;
            if (how !== 'pointer') {
                if (index < state.offset) state.offset = index;
                else if (index >= state.offset + 4) state.offset = index - 3;
                state.offset = Math.max(0, Math.min(state.offset, Math.max(0, state.items.length - 4)));
            }
            appendNearEnd(index); dirty = true;
        }
        function moveTiles(delta) {
            if (!carousel() || !state.items.length) return;
            let index = state.focus === 'feed:more' ? state.items.length : state.items.findIndex(item => item.id === state.selectedId);
            if (index < 0) index = state.offset;
            index = Math.max(0, Math.min(state.items.length - (state.next ? 0 : 1), index + delta));
            focus(index === state.items.length ? 'feed:more' : 'video:' + state.items[index].id);
        }
        function wakeControls() {
            if (state.mode !== 'player') return;
            controlsUntil = Date.now() + 5000; state.controlsVisible = true; dirty = true;
        }
        function cancelScrub() {
            if (scrub || state.scrubMs !== null) { scrub = null; state.scrubMs = null; dirty = true; }
        }
        function validScrub() {
            return scrub && scrub.id === state.player.id && scrub.fullscreen === state.fullscreen && state.connected &&
                state.mode === 'player' && !state.detail && !spelling && ui.isVisible('VIEW') &&
                (!ui.hasFocus || ui.hasFocus('VIEW')) && View.canSeek(state);
        }
        function scrubTime(bar, sx) {
            const ratio = Math.max(0,Math.min(1,((sx-bar.ox)/bar.scale-bar.x)/bar.w));
            return Math.floor(ratio * bar.total);
        }
        function seekTo(ms) {
            if (!requireConnection() || !Number.isFinite(ms) || !View.canSeek(state) || !(state.total>0)) return;
            const target=Math.max(0,Math.min(state.total-1000,Math.floor(ms)));
            cancelScrub();link.send({cmd:'seek',id:state.player.id,ms:target});state.elapsed=target;wakeControls();dirty=true;
        }
        function syncControls() {
            if (state.mode !== 'player' || state.detail) {
                controlsPinned = false; revealTouch = touchDown = false;
                if (!state.controlsVisible) { state.controlsVisible = true; dirty = true; }
                return;
            }
            const pinned = state.player.state !== 'playing' || !state.videoVisible || !!state.player.buffering;
            if (controlsPinned && !pinned) controlsUntil = Date.now() + 5000;
            controlsPinned = pinned;
            const visible = pinned || touchDown || !!scrub || Date.now() < controlsUntil;
            if (visible !== state.controlsVisible) { state.controlsVisible = visible; dirty = true; }
        }
        function signedIn() { return state.account.connected === true || state.auth.state === 'signed_in'; }
        function routeKey() {
            return state.mode + ':' + (state.mode === 'library' ? state.libraryWhich :
                state.mode === 'search' ? state.query : state.mode === 'channel' ? state.ownerId : state.mode === 'home' ? state.feedWhich : '');
        }
        function snapshot() {
            return { mode: state.mode, feedWhich: state.feedWhich, libraryWhich: state.libraryWhich,
                page: state.page, offset: state.offset, items: state.items.slice(), query: state.query, next: state.next,
                error: state.error, focus: state.focus, selectedId: state.selectedId, ownerId: state.ownerId, channelTitle: state.channelTitle,
                loading: state.loading, messagePage: state.messagePage, retryCursor: state.retryCursor,
                mixTicket: state.mixTicket, accountId: state.account.user_id };
        }
        function remember() {
            if (!browsing()) return;
            const key = routeKey(); delete saved[key]; saved[key] = snapshot();
            Object.keys(saved).slice(0, Math.max(0, Object.keys(saved).length - 12)).forEach(old => { delete saved[old]; });
        }
        function pushRoute() {
            remember();
            backStack.push(snapshot());
            if (backStack.length > 32) backStack.shift();
        }
        function restore(point) {
            if (!point) return load('home');
            leaveFullscreen(); Object.assign(state, point); state.detail = null; state.loading = !!point.loading;
            pending = null; dirty = true;
            if (browsing() && PRIVATE.indexOf(state.feedWhich) >= 0 && !signedIn()) {
                state.items = []; state.next = ''; state.loading = false;
                state.error = 'Войдите в VK, чтобы открыть этот раздел.'; focus('feed:signin'); sync(); return;
            }
            if (browsing() && (state.mode === 'home' || PRIVATE.indexOf(state.feedWhich) >= 0) && Number(point.accountId || 0) !== Number(state.account.user_id || 0)) {
                state.items = []; state.next = ''; state.page = state.offset = 0; state.selectedId = null;
                request(false); focus('nav:' + state.mode); sync(); return;
            }
            focus(point.focus || 'nav:home'); sync();
            if (point.loading && browsing()) request(!!(point.items.length && point.next), point.next);
        }
        function requireConnection() {
            if (state.connected) return true;
            note('Нет связи с приложением. Подключение восстановится автоматически.'); return false;
        }
        function request(append, cursor) {
            if (!browsing()) return;
            state.loading = true; state.error = ''; state.messagePage = 0; state.retryCursor = ''; dirty = true;
            pending = { requestId: ++requestId, at: Date.now(), key: routeKey(), which: state.feedWhich, query: state.query,
                ownerId: state.ownerId, append: !!append, cursor: cursor || '', page: state.page };
            if (!state.connected) {
                state.loading = false; state.error = 'Нет связи с приложением. Дождитесь подключения и повторите.';
                pending = null; return;
            }
            if (PRIVATE.indexOf(state.feedWhich) >= 0 && !signedIn()) {
                state.loading = false; state.items = []; state.next = ''; pending = null;
                state.error = 'Войдите в VK, чтобы открыть этот раздел.'; focus('feed:signin'); return;
            }
            const command = state.mode === 'search' ? { cmd: 'search', q: state.query } : { cmd: 'feed', which: state.feedWhich };
            command.requestId = pending.requestId;
            if (state.mode === 'channel') command.owner_id = state.ownerId;
            if (append && cursor) { command.cursor = cursor; command.append = true; }
            link.send(command);
        }
        function load(mode, which, drillDown) {
            if (drillDown) pushRoute();
            else { remember(); backStack.length = 0; }
            pending = null; state.retryCursor = ''; leaveFullscreen(); state.detail = null; state.messagePage = 0;
            if (mode === 'account') mode = 'profile';
            if (['history', 'favorites', 'mine', 'watch_later', 'vk_history'].indexOf(mode) >= 0) { which = mode; mode = 'library'; }
            state.mode = mode; state.mixTicket=null;
            if (mode === 'library') state.libraryWhich = which || state.libraryWhich;
            state.feedWhich = mode === 'library' ? state.libraryWhich : mode === 'home' ? which || 'home' : mode;
            state.page = state.offset = 0; state.items = []; state.next = ''; state.error = ''; state.loading = false;
            swipeDistance = 0;
            if (mode === 'phone') {
                state.remote = null; state.remoteUntil = 0; state.remoteAt = Date.now();
                if (requireConnection()) link.send({ cmd: 'remote', on: true, lang: 'ru' });
            } else if (mode === 'profile') {
                link.send({ cmd: 'auth_status' }); link.send({ cmd: 'account' });
            } else if (mode === 'settings') {
                link.send({ cmd: 'cache_status' });
            } else if (browsing()) {
                const point = saved[routeKey()];
                if (point) { restore(point); return; }
                if (mode !== 'search' || state.query) request(false);
            }
            focus(mode === 'phone' ? 'phone:refresh' : mode === 'home' && which ? 'category:' + which : 'nav:' + mode); sync(); dirty = true;
        }
        function retry() {
            if (state.mode === 'phone') return actions.phone();
            if (state.mode === 'profile') return actions.authStart();
            if (!browsing() || state.loading) return;
            if (state.retryCursor) return request(true, state.retryCursor);
            state.page = state.offset = 0; state.items = []; state.next = ''; request(false);
        }
        function failFeed(text) {
            const wait = pending;
            state.error = String(text || 'VK не ответил. Повторите запрос.');
            state.loading = false; state.messagePage = 0;
            state.retryCursor = wait && wait.append ? wait.cursor : ''; pending = null; dirty = true;
            if (!state.items.length) focus('feed:retry');
        }
        function startSearch(query) {
            remember(); backStack.length = 0; pending = null; state.retryCursor = '';
            state.mode = state.feedWhich = 'search'; state.query = query;
            state.items = []; state.next = ''; state.selectedId = null; state.error = ''; state.loading = false;
            state.page = state.offset = state.messagePage = 0; state.detail = null; leaveFullscreen();
            swipeDistance = 0; cancelScrub(); sync(); dirty = true;
        }
        function receiveList(message) {
            const phone = message.ev === 'results' && message.phone;
            if (phone) {
                startSearch(String(message.q || ''));
            } else {
                if (!pending || pending.key !== routeKey()) return;
                if (message.requestId !== undefined && message.requestId !== pending.requestId) return;
                if ((message.ev === 'results') !== (state.mode === 'search')) return;
                if (message.ev === 'results' && message.q !== pending.query) return;
                if (typeof message.append === 'boolean' && message.append !== pending.append) return;
                if (message.ev === 'feed' && (message.which !== pending.which ||
                    message.which === 'channel' && message.owner_id !== undefined && Number(message.owner_id) !== Number(pending.ownerId))) return;
            }
            const wait = phone ? null : pending;
            if (message.error) { failFeed(message.error); return; }
            if (!phone && PRIVATE.indexOf(state.feedWhich) >= 0 && !signedIn()) {
                failFeed('Войдите в VK, чтобы открыть этот раздел.'); return;
            }
            if (!phone && state.mode === 'channel' && message.owner_id === undefined) {
                failFeed('Канал недоступен в этой версии. Обновите приложение и повторите.'); return;
            }
            if (!Array.isArray(message.items)) { failFeed('VK прислал неполный список видео. Повторите запрос.'); return; }
            if(state.feedWhich==='music_mix')state.mixTicket=message.mixTicket;
            const append = !!(wait && wait.append);
            const rows = Array.isArray(message.items) ? message.items.filter(item => item && ID.test(item.id || '')) : [];
            const seen = Object.create(null), combined = append ? state.items.concat(rows) : rows;
            const oldLength = state.items.length;
            state.items = combined.filter(item => { if (seen[item.id]) return false; seen[item.id] = true; return true; });
            state.next = typeof message.next === 'string' ? message.next : '';
            if (append && oldLength === state.items.length && state.next === wait.cursor) state.next = '';
            if (!carousel() && append && state.items.length > oldLength) state.page = Math.min(Math.floor(oldLength / 4), Math.ceil(state.items.length / 4) - 1);
            state.page = Math.max(0, Math.min(state.page, Math.max(0, Math.ceil(state.items.length / 4) - 1)));
            state.error = ''; state.loading = false; pending = null; state.retryCursor = ''; state.messagePage = 0;
            if (state.feedWhich === 'favorites') state.items.forEach(item => { state.favorites[item.id] = true; });
            if (carousel()) {
                if (!append) state.offset = 0;
                state.offset = Math.max(0, Math.min(state.offset, Math.max(0, state.items.length - (state.focus === 'feed:more' && state.next ? 3 : 4))));
                if (phone) focus(state.items.length ? 'video:' + state.items[0].id : 'search:input');
                else if (append && state.focus === 'feed:more') {
                    const selected = state.items[oldLength] || (!state.next && state.items[state.items.length - 1]);
                    if (selected) focus('video:' + selected.id);
                }
                if (!append && !phone) followTile(state.focus);
            } else if (append || phone) {
                const selected = state.items[append && state.items.length > oldLength ? oldLength : state.page * 4];
                focus(selected ? 'video:' + selected.id : 'nav:search');
            }
            remember(); dirty = true;
            if (wait && wait.startMix && !appHidden && !viewHidden && ui.isVisible('VIEW') &&
                    (!ui.hasFocus || ui.hasFocus('VIEW'))) {
                const first = state.items.find(item => !item.upcoming && item.playable !== false);
                if (first) play(first, true);
            }
        }
        function play(item, newQueue, remote) {
            if (!item || !ID.test(item.id || '') || !requireConnection()) return;
            if (item.upcoming || (item.playable === false && !item.is_live)) {
                actions.message('Трансляция ещё не началась. Откройте её после начала эфира.', item.title || 'Об эфире');
                return;
            }
            state.selectedId = item.id;
            if (state.mode !== 'player') pushRoute();
            pending = null; state.loading = false; state.detail = null; leaveFullscreen();
            if (!newQueue && state.player.id === item.id && ['preparing', 'playing', 'paused'].indexOf(state.player.state) >= 0) {
                state.mode = 'player'; focus('player:toggle'); wakeControls(); sync(); return;
            }
            currentItem = item; state.currentItem = item; state.playError = ''; state.playErrorDetails='';state.playErrorRef=null; state.mode = 'player';
            const position = !item.is_live && state.positions[item.id];
            const at = position && !position.done && position.ms > 10000 ? position.ms : 0;
            state.elapsed = at; state.total = position && position.total || Number(item.duration_s) * 1000 || 0;
            state.player = { state: 'preparing', id: item.id, title: item.title, pct: 0 };
            wakeControls(); sync();
            const command = { cmd: 'play', id: item.id, rect: View.decoderRect(state,ctx.display && ctx.display.place), quality: state.quality, fill: state.videoFill };
            command.foreground = !remote && !appHidden && !viewHidden && !viewCovered && !spelling &&
                !(ui.entry && ui.entry.closed) && ui.isVisible('VIEW') && !!ui.hasFocus && ui.hasFocus('VIEW');
            focusIntent++;
            if(command.foreground && ctx.signals && typeof ctx.signals.proxy==='function')
                command.focusIntent=focusIntent;
            pendingFocus=command.focusIntent?{id:item.id,intent:focusIntent}:null;
            if (at) command.at = at;
            const list = (state.items || []).filter(row => row && !row.upcoming && (row.playable !== false || row.is_live));
            const index = list.findIndex((x) => x && x.id === item.id);
            if (index >= 0) {
                const from = Math.max(0, Math.min(index - 125, list.length - 250));
                command.items = list.slice(from, from + 250).map(row => row.id);
                command.index = index - from;
                if(state.feedWhich==='music_mix' && state.mixTicket)command.mixTicket=state.mixTicket;
            }
            activeMixTicket = command.mixTicket || null;
            // The HMI can restore focus through its stack without a screen focus event.
            if(command.foreground)link.send({cmd:'background_view',value:'focused'});
            link.send(command); viewportKey=item.id+':'+command.rect+':'+state.videoFill+':false'; focus('player:stop');
        }
        function openPlayer() {
            if (state.mode !== 'player') pushRoute();
            pending = null; state.mode = 'player'; state.detail = null; state.loading = false; leaveFullscreen();
            focus('player:toggle'); wakeControls(); sync();
        }
        function publishViewport(rect, full) {
            if (!state.connected || !knownPlayerId || knownPlayerId !== state.player.id) return;
            const key = knownPlayerId + ':' + rect + ':' + state.videoFill + ':' + full;
            if (key === viewportKey) return;
            link.send({cmd:'fill',id:knownPlayerId,generation:state.player.generation,on:state.videoFill,rect:rect,fullscreen:full});
            viewportKey = key;
        }
        function leaveFullscreen() {
            if (!fullscreenRequested) return;
            fullscreenRequested = false;
            publishViewport(View.decoderRect(Object.assign({},state,{fullscreen:false}),ctx.display && ctx.display.place),false);
        }
        function fullscreen(on) {
            if (on && (state.mode !== 'player' || state.detail || spelling || (!state.allowVideoInMotion && parked.moving()) ||
                !state.connected || !ui.isVisible('VIEW') || ui.hasFocus && !ui.hasFocus('VIEW') ||
                ['playing', 'paused'].indexOf(state.player.state) < 0)) return;
            fullscreenRequested = on;
            if (on) wakeControls();
            focus('player:fullscreen'); sync();
        }
        async function input(title, consume) {
            if (parked.moving()) { note('Клавиатура доступна на стоянке'); return; }
            if (spelling) return;
            spelling = true;
            try {
                if(ctx.display && ctx.display.setNativeInput)ctx.display.setNativeInput(true);
                sync();
                const text=await spell(ctx.app,title);
                if (text && String(text).trim()) consume(String(text).trim());
                if(!ui.embedded)ui.open('VIEW');
            } catch(error) {
                note('Не удалось открыть клавиатуру. Повторите на стоянке.');
            } finally {
                spelling=false;
                if(ctx.display && ctx.display.setNativeInput)ctx.display.setNativeInput(false);
                sync(); dirty=true;
            }
        }
        function search() {
            input('Поиск VK Видео', text => {
                startSearch(text.slice(0, 200)); request(false); focus('search:input');
            });
        }
        function dismissMotionDialog() {
            if (!state.motionAsk) return;
            state.motionAsk = false;
            if (state.mode === 'settings') focus('motion:allow');
            dirty = true;
        }
        function back() {
            if (state.motionAsk) { dismissMotionDialog(); return true; }
            cancelScrub();
            if(comments.close())return true;
            if (state.detail) {
                const key = state.detail.returnFocus; state.detail = null; focus(key); return true;
            }
            if (state.fullscreen) { fullscreen(false); return true; }
            if (backStack.length) { restore(backStack.pop()); return true; }
            if (state.mode !== 'home') { load('home'); return true; }
            return false;
        }
        const actions = {
            comments,
            openComments(){if(!requireConnection()||state.mode!=='player')return;cancelScrub();if(state.fullscreen)fullscreen(false);comments.open();},
            musicMix() {
                if (!requireConnection()) return;
                if (state.feedWhich === 'music_mix' && state.loading) return;
                if (state.feedWhich === 'music_mix') request(false);
                else {
                    delete saved['home:music_mix'];
                    load('home', 'music_mix', true);
                }
                if (pending) pending.startMix = true;
                focus('music:mix');
            },
            category(which) {
                if (!View.CATEGORIES.some(row => row[0] === which)) return;
                if (state.mode !== 'home' || state.feedWhich !== which) load('home', which);
                focus('category:' + which);
            },
            nav(mode) { if (mode === state.mode) return; load(mode); ui.open('VIEW'); }, play, search, retry, back,
            library(which) { if (state.mode !== 'library' || which !== state.libraryWhich) load('library', which); },
            page(delta) {
                if (carousel()) return moveTiles(delta * 4);
                if (!browsing() || state.loading) return;
                const page = state.page + delta, pages = Math.max(1, Math.ceil(state.items.length / 4));
                if (delta > 0 && page >= pages && state.next) return request(true, state.next);
                state.page = Math.max(0, Math.min(pages - 1, page));
                focus(state.items[state.page * 4] ? 'video:' + state.items[state.page * 4].id : 'nav:' + state.mode);
            },
            more() { if (!state.loading) state.retryCursor ? retry() : state.next && request(true, state.next); },
            moveTiles, wakeControls,
            skip(direction) {
                if (state.controlsVisible===false) { wakeControls(); return; }
                const p=state.player, available=direction==='next' ? p.canNext : direction==='previous' && p.canPrevious;
                if (!available || !state.connected || state.mode!=='player' || state.detail || spelling ||
                    !knownPlayerId || knownPlayerId!==p.id || !Number.isSafeInteger(p.generation) ||
                    !['playing','paused','preparing'].includes(p.state)) return;
                cancelScrub(); wakeControls();
                link.send({cmd:direction,id:p.id,generation:p.generation});
            },
            seek(delta) {
                seekTo(state.elapsed+delta);
            },
            seekTo,
            zoom() {
                state.videoFill=!state.videoFill;settings.set('videoFill',state.videoFill);wakeControls();sync();dirty=true;
            },
            toggle() {
                if (!requireConnection()) return;
                if (['error', 'ended', 'idle'].indexOf(state.player.state) >= 0) { if (currentItem) play(currentItem); }
                else if (['playing', 'paused'].indexOf(state.player.state) >= 0) link.send({ cmd: state.player.state === 'paused' ? 'resume' : 'pause' });
            },
            restart() { actions.seek(-state.elapsed); },
            favorite() { if (requireConnection() && state.player.id) link.send({ cmd: 'favorite', id: state.player.id }); },
            stop() {
                if (!requireConnection()) return;
                focusIntent++;activeMixTicket = null; link.send({ cmd: 'stop' }); state.player = { state: 'idle' }; state.elapsed = state.total = 0;
                if (ctx.background) ctx.background('playing', false);
                link.send({ cmd: 'positions' }); restore(backStack.pop());
            },
            openPlayer, fullscreen() { fullscreen(!state.fullscreen); },
            channel(item) {
                item = item || currentItem;
                if (!item || !Number.isFinite(Number(item.owner_id)) || !Number(item.owner_id)) return;
                pushRoute(); state.ownerId = Number(item.owner_id); state.channelTitle = item.channel || 'Канал VK';
                state.mode = 'channel'; state.feedWhich = 'channel'; state.page = 0; state.items = []; state.next = ''; state.detail = null;
                request(false); focus('channel:back'); sync();
            },
            phone() {
                if (state.mode !== 'phone') load('phone', null, true);
                else if (requireConnection()) {
                    state.remote = null; state.remoteUntil = 0; state.remoteAt = Date.now();
                    link.send({ cmd: 'remote', on: true, lang: 'ru' }); dirty = true;
                }
            },
            authStart() {
                if (!requireConnection()) return;
                if (parked.moving()) { note('Войдите в VK на стоянке'); return; }
                if (state.mode !== 'profile') load('profile');
                authGeneration++; state.auth = { state: 'starting' }; authAt = Date.now();
                link.send({ cmd: 'auth_start' }); focus('auth:cancel');
            },
            authCancel() {
                authGeneration++; authAt = 0; link.send({ cmd: 'auth_cancel' });
                state.auth = { state: 'cancelled' }; focus('auth:start');
            },
            authCode() {
                if (state.auth.state !== 'code_required' || !requireConnection()) return;
                const generation = authGeneration;
                input('Код подтверждения VK', text => {
                    if (parked.moving()) return note('Подтвердите вход на стоянке');
                    if (generation !== authGeneration || state.auth.state !== 'code_required' || state.authUntil && state.authUntil <= Date.now()) return note('Сессия входа завершена. Обновите QR-код.');
                    const code = text.replace(/\s/g, '');
                    if (!/^\d{4,10}$/.test(code)) return note('Введите одноразовый код от VK: от 4 до 10 цифр.');
                    link.send({ cmd: 'auth_code', code });
                    state.auth = Object.assign({}, state.auth, { state: 'waiting', error: '' }); dirty = true;
                });
            },
            logout() {
                if (!requireConnection()) return;
                authGeneration++; link.send({ cmd: 'sign_out' }); state.authBusy = true; authAt = Date.now(); note('Выход из VK…');
            },
            quality(value) {
                if (['auto', '360', '480', '720'].indexOf(value) < 0) return;
                settings.set('quality', value); state.quality = value; dirty = true;
                note('Качество следующего видео: ' + (value==='auto'?'Авто':value+'p'));
            },
            allowMotion() {
                if (!state.allowVideoInMotion) { state.motionAsk = true; focus('motion:cancel'); dirty = true; return; }
                state.allowVideoInMotion = false; settings.set('allowVideoInMotion', false); sync(); dirty = true;
            },
            motionConfirm() {
                if (!state.motionAsk) return;
                state.motionAsk = false; state.allowVideoInMotion = true; settings.set('allowVideoInMotion', true);
                focus('motion:allow'); sync(); dirty = true;
            },
            motionCancel: dismissMotionDialog,
            catsMore() { state.catsMore = !state.catsMore; focus(state.catsMore ? 'category:back' : 'category:more'); dirty = true; },
            autoplayToggle() { state.autoplay = !state.autoplay; settings.set('autoplay', state.autoplay); holdPlayback(); sync(); dirty = true; },
            network(mode) {
                if (!requireConnection()) return;
                mode = mode || (state.account.network === 'wireguard' ? 'direct' : 'wireguard');
                link.send({ cmd: 'network', mode }); note('Меняем подключение…');
            },
            clearCache() {
                if (!requireConnection() || state.cache.busy) return;
                state.cache = Object.assign({}, state.cache, { busy: true, error: '', cleared: false }); cacheAt = Date.now();
                link.send({ cmd: 'clear_cache' }); dirty = true;
            },
            details(item) {
                item = item || currentItem || {};
                const pos = state.positions[item.id];
                const title=item.title && item.title!==item.id?item.title:
                    item.id===state.player.id && state.player.title!==item.id?state.player.title:'';
                state.detail = { title: 'О видео', text: [title || 'Видео', item.channel || '',
                    Number(item.duration_s) > 0 ? 'Длительность: ' + View.clock(Number(item.duration_s) * 1000) : '',
                    pos && !pos.done && pos.ms > 10000 ? 'Продолжить с ' + View.clock(pos.ms) : '',
                    item.id === state.player.id ? state.playErrorDetails || state.playError || '' : ''].filter(Boolean).join('\n\n'), page: 0, returnFocus: state.focus };
                focus('detail:close');
            },
            errorDetails() {
                const report=state.diagnosticReports.find(r=>r.ref===state.playErrorRef);
                actions.message(report?report.details:state.playErrorDetails || state.playError,'Ошибка воспроизведения');
                if(state.detail && state.playErrorRef)state.detail.diagnosticRef=state.playErrorRef;
            },
            diagnostics() {
                showDiagnostic(0);
                if(state.connected)link.send({cmd:'diagnostics'});
            },
            diagnosticMove(delta) { showDiagnostic((state.detail && state.detail.diagnosticIndex || 0)+delta); },
            message(text, title) {
                const report=state.diagnosticReports.find(r=>r.message===text || r.details===text);
                state.detail = { title: title || 'Сообщение', text: report?report.details:String(text || ''),
                    diagnosticRef:report && report.ref,page: 0, returnFocus: state.focus }; focus('detail:close');
            },
            detailPage(delta) { if (state.detail) { state.detail.page = Math.max(0, state.detail.page + delta); dirty = true; } },
            messagePage(delta) { state.messagePage = Math.max(0, state.messagePage + delta); dirty = true; }
        };
        const link = new Connection(log, message => {
            if (!message || typeof message.ev !== 'string') return;
            if(message.diagnostic)diagnostic(message.diagnostic,message.ev==='diagnostic_update');
            switch (message.ev) {
            case 'diagnostics':
                if(Array.isArray(message.items)){
                    state.diagnosticReports=message.items.filter(r=>r && typeof r.ref==='string' && typeof r.details==='string').slice(0,8);
                    if(state.diagnosticReports.length)state.latestDiagnostic=state.diagnosticReports[0];
                    if(state.detail && state.detail.diagnosticJournal)showDiagnostic(0);
                }
                break;
            case 'diagnostic_update':
                if(message.diagnostic && message.diagnostic.severity==='warning' && !appHidden && !viewHidden)note(message.diagnostic.message);
                break;
            case 'client_error': {
                const code=message.code==='UI_CONNECTION'?'UI_CONNECTION':'UI_HANDLER';
                const r={ref:message.clientRef || 'ui-'+Date.now().toString(36)+'-'+(++clientFailureSerial),at:'',scope:'client',code,
                    message:'['+code+'] '+(code==='UI_CONNECTION'?'Нет связи со службой VDrive':'Ошибка обработки интерфейса'),
                    details:'['+code+'] '+(code==='UI_CONNECTION'?'Соединение со службой прервано.':'Не удалось обработать ответ службы.')+
                        '\nВерсия приложения: '+state.version+'\nПосле восстановления связи запись будет передана в журнал службы.'};
                diagnostic(r,false);note(r.message);break;
            }
            case 'connected':
                dismissMotionDialog();
                lastEndToken=null; // Repeat the one-shot acknowledgement if the previous socket lost it.
                state.connected = true; restorePlayerOnConnect = true; videoMode = null; knownPlayerId=null;viewportKey='';thumbnailRequests.clear();
                link.send({ cmd: 'hello', app: state.version, mixTicket: activeMixTicket || undefined }); link.send({ cmd: 'status' }); link.send({ cmd: 'positions' });
                link.send({ cmd: 'auth_status' }); link.send({ cmd: 'account' }); link.send({ cmd: 'video', on: false });
                pendingClientFailures.splice(0).forEach(packet=>link.send(packet));
                if (browsing() && (state.mode !== 'search' || state.query) &&
                        !(activeMixTicket && state.feedWhich === 'music_mix' && state.mixTicket === activeMixTicket)) request(false);
                if (state.mode === 'phone') actions.phone();
                if (state.mode === 'settings') link.send({ cmd: 'cache_status' });
                sync(); break;
            case 'disconnected':
                comments.close(true);
                focusIntent++;
                dismissMotionDialog();
                knownPlayerId=null;viewportKey='';cancelScrub();
                if (ctx.background) ctx.background('playing',false);
                state.connected = false; state.loading = false; state.videoVisible = false; pending = null; videoMode = null; state.cache.busy = false;
                if (browsing()) state.error = 'Нет связи с приложением. Подключение восстановится автоматически, затем повторите запрос.';
                if (state.mode === 'phone') state.remote = { error: 'Связь потеряна. После подключения обновите QR-код.' };
                if (['starting', 'waiting', 'code_required'].indexOf(state.auth.state) >= 0) {
                    authGeneration++; state.auth = { state: 'error', error: 'Связь потеряна. Подключитесь и повторите вход.' };
                }
                sync(); break;
            case 'hello': state.capabilities = Array.isArray(message.caps) ? message.caps : []; break;
            case 'comments':comments.receive(message);break;
            case 'account': {
                const oldNetwork = state.account.network, wasConnected = state.account.connected;
                const wasSignedIn = state.auth.state === 'signed_in';
                const identityChanged = message.user_id !== undefined && Number(message.user_id || 0) !== Number(state.account.user_id || 0);
                if(identityChanged||message.network!==undefined&&message.network!==oldNetwork||message.connected!==undefined&&message.connected!==wasConnected)comments.close(true);
                state.account = Object.assign({}, state.account, message);
                if (typeof message.connected === 'boolean') {
                    if (message.connected) state.auth = { state: 'signed_in', name: message.name || '' };
                    else if (state.auth.state === 'unknown' || state.auth.state === 'signed_in') state.auth = { state: 'signed_out' };
                }
                if ((wasConnected !== message.connected && message.connected !== undefined) || identityChanged) {
                    Object.keys(saved).forEach(key => { if (/^(home|subscriptions|library):/.test(key)) delete saved[key]; });
                    if (wasConnected && !message.connected && PRIVATE.indexOf(state.feedWhich) >= 0) {
                        state.items = []; state.next = ''; state.error = 'Войдите в VK, чтобы открыть этот раздел.'; state.loading = false; pending = null;
                    } else if (browsing() && (PRIVATE.indexOf(state.feedWhich) >= 0 || state.mode === 'home' && (wasConnected !== undefined || message.connected))) {
                        state.items = []; state.next = ''; state.page = 0; request(false);
                    }
                }
                if (message.connected && (!wasSignedIn || identityChanged) && state.mode === 'profile') focus('profile:subscriptions');
                if (oldNetwork && oldNetwork !== message.network) {
                    state.thumbs = {}; thumbnailRequests.clear(); Object.keys(saved).forEach(key => { delete saved[key]; });
                    if (browsing() && (state.mode !== 'search' || state.query)) { state.page = 0; state.items = []; state.next = ''; request(false); }
                    note('Подключение: ' + (message.network === 'wireguard' ? 'WireGuard' : 'напрямую'));
                }
                break;
            }
            case 'auth': {
                const oldState = state.auth.state;
                if (['signed_out', 'starting', 'waiting', 'code_required', 'signed_in', 'expired', 'cancelled', 'error'].indexOf(message.state) < 0) break;
                state.auth = Object.assign({}, message); state.authUntil = Number(message.expires) > 0 ? Date.now() + Number(message.expires) * 1000 : 0;
                state.authRemaining = Math.max(0, Math.ceil(Number(message.expires) || 0));
                state.authBusy = false; if (message.state !== 'starting') authAt = 0;
                if (['signed_in', 'signed_out', 'expired', 'cancelled', 'error'].indexOf(message.state) >= 0) authGeneration++;
                if (message.state === 'signed_in') {
                    state.account = Object.assign({}, state.account, { connected: true, name: message.name || state.account.name || '' });
                    if (oldState !== 'signed_in') {
                        Object.keys(saved).forEach(key => { if (/^(home|subscriptions|library):/.test(key)) delete saved[key]; }); note('Вход в VK подтверждён');
                        if (browsing() && PRIVATE.indexOf(state.feedWhich) >= 0) request(false);
                        if (state.mode === 'profile') focus('profile:subscriptions');
                    }
                } else if (message.state === 'signed_out') {
                    state.account = Object.assign({}, state.account, { connected: false, name: '' });
                    if (oldState === 'signed_in') {
                        Object.keys(saved).forEach(key => { if (/^(home|subscriptions|library):/.test(key)) delete saved[key]; });
                        if (PRIVATE.indexOf(state.feedWhich) >= 0) { state.items = []; state.next = ''; state.loading = false; pending = null; }
                    }
                }
                if (state.mode === 'profile' && oldState !== message.state && ['expired', 'cancelled', 'error'].indexOf(message.state) >= 0) focus('auth:start');
                if (state.mode === 'profile' && message.state === 'code_required') focus('auth:code');
                break;
            }
            case 'mix_sync':
            case 'mix_append': {
                const syncQueue = message.ev === 'mix_sync';
                if (typeof message.ticket !== 'string' || syncQueue && message.ticket !== activeMixTicket) break;
                if (syncQueue && !message.active) {
                    activeMixTicket = null;
                    if (browsing() && state.feedWhich === 'music_mix' && state.mixTicket === message.ticket) request(false);
                    break;
                }
                if (!Array.isArray(message.items)) break;
                const update = point => {
                    if (!point || point.mixTicket !== message.ticket || point.feedWhich !== 'music_mix') return;
                    const anchor = point.items[point.offset || 0];
                    point.items = syncQueue ? message.items.slice() : point.items.slice(message.drop || 0).concat(message.items);
                    const index = anchor ? point.items.findIndex(item => item.id === anchor.id) : -1;
                    point.offset = Math.max(0, Math.min(index, point.items.length - 4));
                    if (!point.items.some(item => item.id === point.selectedId)) {
                        const current = syncQueue && point.items[message.index];
                        point.selectedId = current ? current.id : null;
                        if (point.focus && point.focus.indexOf('video:') === 0) point.focus = current ? 'video:' + current.id : 'music:mix';
                    }
                    if (syncQueue) { point.error = ''; point.loading = false; }
                };
                update(state);
                backStack.forEach(update);
                Object.keys(saved).forEach(key => update(saved[key]));
                dirty = true; break;
            }
            case 'feed': case 'results': receiveList(message); break;
            case 'positions': {
                if (!Array.isArray(message.items)) break;
                const positions = {};
                message.items.forEach(item => {
                    if (item && ID.test(item.id || '') && Number.isFinite(Number(item.ms))) positions[item.id] = Object.assign({}, item, { ms: Math.max(0, Number(item.ms)), total: Math.max(0, Number(item.total) || 0) });
                });
                state.positions = positions; break;
            }
            case 'opened': if (message.item) play(message.item,false,true); break;
            case 'foreground_focus_cancel':
                if(message.intent===focusIntent)focusIntent++;
                break;
            case 'foreground_focus': {
                const until=Math.min(Date.now()+2400,message.expires);
                const current=()=>Date.now()<=until && message.intent===focusIntent && state.connected && state.mode==='player' &&
                    state.player.state==='preparing' && state.player.id===message.id &&
                    !appHidden && !viewHidden && !viewCovered && !spelling && !(ui.entry && ui.entry.closed) &&
                    ui.isVisible('VIEW') && !!ui.hasFocus && ui.hasFocus('VIEW');
                const reply=status=>link.send({cmd:'foreground_focus',intent:message.intent,ticket:message.ticket,status:current()?status:'denied'});
                if(!current())reply('denied');
                else selectedSource.activate(current,message.verify===true,message.intent).then(reply,()=>reply('denied'));
                break;
            }
            case 'background_source': {
                const hidden=()=>state.connected && (message.continuation===true || appHidden || viewHidden || (viewCovered && !spelling && !ui.isVisible('SETTINGS')) || ui.entry && ui.entry.closed);
                if(typeof message.ticket==='string' && hidden())selectedSource().then(source=>{
                    link.send({cmd:'background_source',ticket:message.ticket,source:hidden()?source:null,reason:hidden()?selectedSource.reason():'hidden'});
                });
                break;
            }
            case 'state': {
                const restore = restorePlayerOnConnect;
                restorePlayerOnConnect = false;
                const oldId = state.player.id;
                const oldPlayerState = state.player.state;
                // The prior file can report PLAY while its handoff finishes.
                // Keep the newly clicked item preparing for its exact focus ticket.
                if(pendingFocus && pendingFocus.intent===focusIntent && state.player.state==='preparing' &&
                        state.player.id===pendingFocus.id && message.id && message.id!==pendingFocus.id &&
                        ['preparing','playing','paused'].includes(message.state))break;
                if(pendingFocus && message.id===pendingFocus.id && message.state!=='preparing')pendingFocus=null;
                if (message.state === 'ended' && message.endToken) {
                    if (message.endToken === lastEndToken || message.id !== oldId || oldPlayerState === 'idle' ||
                        (Number.isInteger(message.generation) && Number.isInteger(state.player.generation) &&
                            message.generation!==state.player.generation)) break;
                    lastEndToken = message.endToken;
                }
                if(['error','idle','ended'].includes(message.state))focusIntent++;
                const replacement=message.id!==undefined && message.id!==oldId ||
                    Number.isInteger(message.generation) && message.generation!==state.player.generation;
                state.player = Object.assign({}, state.player, replacement ? {sourceHeight:null,canNext:false,canPrevious:false,endToken:null} : {}, message);
                if (message.seeking && message.id===oldId && Number.isSafeInteger(message.durationMs) && message.durationMs>0) state.total=message.durationMs;
                if (message.state === 'ended') state.player.endToken = message.endToken;
                if (restore && message.fullscreen === true && ID.test(message.id || '') &&
                        ['preparing','playing','paused'].includes(message.state)) {
                    if (browsing()) pushRoute();
                    pending = null; state.loading = false; state.detail = null; state.mode = 'player';
                    fullscreenRequested = true; focus('player:fullscreen'); wakeControls();
                }
                if (message.id !== undefined) knownPlayerId=ID.test(message.id || '') ? message.id : null;
                if (message.state === 'playing') { delete saved['library:history'];
                    if(oldPlayerState!=='playing' || oldId!==message.id)selectedSource().then(source=>reportView('source-'+(source?'ready':selectedSource.reason()))); }
                if (message.state === 'playing' && !message.buffering) {state.playError = '';state.playErrorDetails='';state.playErrorRef=null;}
                if (message.id && message.id !== oldId) {
                    state.elapsed = state.total = 0;
                    currentItem = state.items.find(item => item.id === message.id) || { id: message.id, title: message.title || '' }; state.currentItem = currentItem;
                }
                holdPlayback();
                if (state.mode === 'player' && oldPlayerState === 'preparing' && message.state === 'playing' && state.focus === 'player:stop') focus('player:toggle');
                if (state.mode==='player' && (state.focus==='player:next' && !state.player.canNext ||
                    state.focus==='player:previous' && !state.player.canPrevious))
                    focus(message.state==='preparing' ? 'player:stop' : 'player:toggle');
                if (['ended', 'idle'].indexOf(message.state) >= 0) link.send({ cmd: 'positions' });
                if (state.autoplay && message.state === 'ended' && typeof message.endToken === 'string' && message.endToken)
                    link.send({ cmd: 'advanceEnded', endToken: message.endToken });
                sync(); break;
            }
            case 'time':
                state.elapsed = Math.max(0, Number(message.elapsed) || 0); state.total = Math.max(0, Number(message.total) || 0);
                if (state.player.id && state.total) state.positions[state.player.id] = { ms: state.elapsed, total: state.total, done: state.total - state.elapsed < Math.max(5000, state.total * 0.05) };
                break;
            case 'error': {
                const text = String(message.msg || message.error || 'Не удалось выполнить действие');
                const unsupported = /неизвестн.*команд|unknown.*cmd|unknown.*command/i.test(text);
                if (message.scope === 'playback') { state.playError = text;
                    state.playErrorDetails=typeof message.details==='string'?message.details:text;state.playErrorRef=message.ref || message.diagnostic && message.diagnostic.ref;note(text); }
                else if (message.requestId !== undefined) {
                    if (pending && message.requestId === pending.requestId && pending.key === routeKey()) failFeed(text);
                } else if (state.auth.state === 'starting' || state.authBusy) {
                    state.auth = { state: 'error', error: unsupported ? 'Вход VK недоступен в этой версии. Обновите приложение и повторите.' : text };
                    if (state.account.connected) note(state.auth.error);
                    state.authBusy = false; authAt = 0; if (state.mode === 'profile') focus('auth:start');
                } else if (state.cache.busy) {
                    state.cache = { error: unsupported ? 'Очистка недоступна. Обновите приложение и повторите.' : text }; cacheAt = 0;
                } else if (!unsupported && state.mode === 'player') { state.playError = text; state.playErrorDetails=message.details || text;state.playErrorRef=message.ref; note(text); }
                else if (!unsupported) note(text);
                break;
            }
            case 'favorites':
                if (Array.isArray(message.ids)) {
                    state.favorites = {};
                    message.ids.slice(0,200).forEach(id => { if (ID.test(id || '')) state.favorites[id] = true; });
                }
                break;
            case 'favorite':
                if (message.id) state.favorites[message.id] = !!message.on;
                if (!message.on) {
                    backStack.concat(saved['library:favorites'], state.mode === 'library' ? state : null).forEach(point => {
                        if (!point || point.feedWhich !== 'favorites') return;
                        point.items = point.items.filter(item => item.id !== message.id);
                        point.page = Math.max(0, Math.min(point.page, Math.ceil(point.items.length / 4) - 1));
                    });
                }
                delete saved['library:favorites']; note(message.on ? 'Добавлено в избранное автомобиля' : 'Удалено из избранного автомобиля'); break;
            case 'remote':
                state.remote = message; state.remoteAt = 0;
                state.remoteRemaining = Math.max(0, Math.ceil(Number(message.expires) || 0));
                state.remoteUntil = Number(message.expires) > 0 ? Date.now() + Number(message.expires) * 1000 : 0; break;
            case 'cache': {
                const busy = state.cache.busy && typeof message.cleared !== 'boolean' && !message.error;
                const failed = state.cache.busy && message.cleared === false && !message.error;
                state.cache = Object.assign({}, state.cache, message, { busy: !!busy });
                if (failed) {state.cache.error = 'Не удалось очистить весь кэш. Повторите.';clientFailure('UI_CACHE',state.cache.error);}
                if (!busy) cacheAt = 0;
                if (message.cleared) { state.thumbs = {}; thumbnailRequests.clear(); note('Кэш видео очищен'); } break;
            }
            case 'thumb': {
                const size = message.w === 320 && message.h === 180 || message.w === 160 && message.h === 90;
                if (!ID.test(message.id || '') || !size || typeof message.rgba !== 'string') break;
                const bytes = message.w * message.h * 4;
                if (message.rgba.length !== 4 * Math.ceil(bytes / 3)) break;
                const data = Buffer.from(message.rgba, 'base64'); if (data.length !== bytes) break;
                thumbnailRequests.delete(message.id); const pid = imageSlot++; if (imageSlot >= 56) imageSlot = 8;
                Object.keys(state.thumbs).forEach(id => { if (state.thumbs[id].pid === pid) delete state.thumbs[id]; });
                Images.setImage(pid, message.w, message.h, data); state.thumbs[message.id] = { pid }; break;
            }
            }
            dirty = true;
        },{dataDir:ctx.dataDir});
        // Ui.image and the kit's HMI methods already catch and log publication
        // errors. Observe that same logger so swallowed errors reach the journal.
        for(const level of ['warn','error']){
            const original=log[level];if(typeof original!=='function')continue;
            log[level]=function(){
                const args=Array.prototype.slice.call(arguments),first=String(args[0] || '');
                if(level==='error' || /^(image |destroy handle:|no RHMI component|settings save:|(?:open|close|text|cell|rows|selected|visible|enabled|checked) |hmi visible:)/.test(first)){
                    const message=args.map(v=>String(v && v.stack || v)).join(' ');
                    try{clientFailure(/^image |^destroy handle:/.test(first)?'UI_HMI':'UI_RUNTIME',message);}catch(e){}
                }
                return original.apply(this,arguments);
            };
        }
        Object.keys(actions).forEach(key=>{
            const run=actions[key];if(typeof run!=='function')return;
            actions[key]=function(){
                try{
                    const result=run.apply(this,arguments);
                    return result && typeof result.then==='function'?result.catch(e=>{clientFailure('UI_ACTION',e);throw e;}):result;
                }catch(e){clientFailure('UI_ACTION',e);throw e;}
            };
        });
        function sync() {
            if (scrub && !validScrub()) cancelScrub();
            const moving = parked.moving();
            if (state.moving !== moving) dirty = true;
            state.moving = moving;
            const viewActive = !appHidden && !viewHidden && !viewCovered && !(ui.entry && ui.entry.closed) &&
                ui.isVisible('VIEW') && (!ui.hasFocus || ui.hasFocus('VIEW'));
            if (lastViewActive && !viewActive && state.connected && state.player.state === 'preparing')
                link.send({cmd:'background_view',value:'covered'});
            lastViewActive=viewActive;
            if (state.motionAsk && (state.mode !== 'settings' || !viewActive)) dismissMotionDialog();
            const visible = state.connected && viewActive && !spelling && !state.detail && state.mode === 'player';
            const gpu = ctx.display && ctx.display.gpu && ctx.display.gpu.native ? ctx.display.gpu : null;
            if(gpu && gpu!==observedGpu && typeof gpu.on==='function') {
                observedGpu=gpu;gpu.on('state',()=>sync());gpu.on('close',()=>sync());
            }
            const want = visible && (!state.moving || state.allowVideoInMotion);
            const queueContinues = ['preparing', 'playing', 'paused'].includes(state.player.state) ||
                (state.player.state === 'ended' && state.autoplay && state.player.endToken);
            if (!state.connected || state.mode !== 'player' || state.detail || spelling || !queueContinues ||
                    (visible && state.fullscreen && state.moving && !state.allowVideoInMotion)) {
                if (state.connected && queueContinues) leaveFullscreen();
                else fullscreenRequested = false;
            }
            const full = fullscreenRequested && want;
            // Keep the entire physical display for fullscreen video. Its
            // native host and navigation history stay in place.
            if(ui.embedded && gpu && gpu.info && gpu.info.embedBox && gpu.info.layer &&
                    gpu.embedded===!!fullscreenRequested){
                gpu.setEmbedded(!fullscreenRequested);ctx.display._place();
            }
            if(full&&state.comments){comments.close(true);focus('player:fullscreen');}
            if (state.fullscreen !== full) {
                state.fullscreen = full; dirty = true; cancelScrub();
                if (full) focus('player:fullscreen');
                else if (state.mode === 'player' && !state.detail) focus(['playing', 'paused'].includes(state.player.state) ? 'player:toggle' : 'player:stop');
            }
            if (want !== videoMode) { link.send({ cmd: 'video', on: want }); videoMode = want; }
            if (want && knownPlayerId && knownPlayerId===state.player.id && ['preparing','playing','paused'].indexOf(state.player.state)>=0) {
                publishViewport(View.decoderRect(state,ctx.display && ctx.display.place),state.fullscreen);
            }
            let inode = null;
            const frameFile = VIDEO;
            if (want && ['playing', 'paused'].indexOf(state.player.state) >= 0) {
                try { const stat = fs.statSync(frameFile); inode = stat.isFile() ? stat.ino : null; } catch (error) { /* first frame pending */ }
            }
            if (gpu) { if (!inode || inode !== videoInode) gpu.dropVideo(1); if (inode) gpu.video(1, frameFile); }
            videoInode = inode; const shown = !!(inode && gpu);
            if (state.videoVisible !== shown) dirty = true; state.videoVisible = shown;
            syncControls();
        }
        ['BTN_FIND', 'BTN_PLAY', 'BTN_RW', 'BTN_FF', 'BTN_LIST'].forEach((id, index) => {
            ui.onClick(id, () => {
                const wasFullscreen = state.fullscreen;
                if (wasFullscreen && state.controlsVisible === false) { wakeControls(); return; }
                if (wasFullscreen) fullscreen(false);
                if (id === 'BTN_LIST' && wasFullscreen) return;
                [search, actions.toggle, () => actions.seek(-10000), () => actions.seek(10000), () => actions.nav('home')][index]();
            });
            if (ctx.hideButton) ctx.hideButton(id, true);
        });
        if (ctx.onPageFocus) ctx.onPageFocus((key, how) => {
            if (state.focus !== key) { state.focus = key; dirty = true; }
            if (key && key.indexOf('video:') === 0) state.selectedId = key.slice(6);
            followTile(key, how);
            if (state.mode === 'player' && key && key.indexOf('player:') === 0) wakeControls();
        });
        if (ctx.onTouch) ctx.onTouch((phase,sx,sy,targetKey) => {
            if(phase===1){
                commentsControlTouch=!!state.comments&&typeof targetKey==='string'&&targetKey.indexOf('comments:')===0&&targetKey!=='comments:body';
                commentsGesture=state.comments&&targetKey==='comments:body'?{pane:state.comments,x:sx,y:sy,ax:sx,ay:sy,dragged:false}:null;
                if(commentsGesture)focus('comments:body');
            }
            if(commentsControlTouch){if(phase===3)commentsControlTouch=false;return false;}
            if(commentsGesture){
                const g=commentsGesture,scale=ctx.display&&ctx.display.place&&ctx.display.place.scale||1;
                if(g.pane!==state.comments||!ui.isVisible('VIEW')||ui.hasFocus&&!ui.hasFocus('VIEW')){commentsGesture=null;return true;}
                if(Math.max(Math.abs(sx-g.x),Math.abs(sy-g.y))>14*scale)g.dragged=true;
                if(phase===2&&g.dragged){
                    const dx=g.ax-sx,dy=g.ay-sy,delta=Math.abs(dy)>=Math.abs(dx)?dy:dx;
                    if(Math.abs(delta)>=60*scale){comments.move(Math.sign(delta));g.ax=sx;g.ay=sy;}
                }
                if(phase===3){commentsGesture=null;if(!g.dragged&&targetKey==='comments:body')comments.select();}
                return true;
            }
            if (phase === 1) noticeTouch = targetKey === 'notice:details';
            if (noticeTouch) {
                if (phase === 3) noticeTouch = false;
                return false;
            }
            if (phase === 1) swipeDistance = 0;
            if (phase === 3) swipeDistance = 0;
            if (phase===1) {cancelScrub();scrubGesture=false;}
            if (scrubGesture) {
                if (validScrub()) {scrub.ms=scrubTime(scrub.bar,sx);state.scrubMs=scrub.ms;dirty=true;}
                else cancelScrub();
                if (phase===3) {const target=scrub && scrub.ms;cancelScrub();scrubGesture=false;if(typeof target==='number')seekTo(target);}
                wakeControls();return true;
            }
            if (phase===1 && state.mode==='player' && !state.detail && !spelling && state.connected &&
                state.controlsVisible!==false && ui.isVisible('VIEW') && (!ui.hasFocus || ui.hasFocus('VIEW')) &&
                state.total>0 && View.canSeek(state)) {
                const bar=View.seekBar(state,ctx.display && ctx.display.place),x=(sx-bar.ox)/bar.scale,y=(sy-bar.oy)/bar.scale;
                if (x>=bar.x && x<=bar.x+bar.w && y>=bar.y && y<=bar.y+bar.h) {
                    bar.total=state.total;scrub={id:state.player.id,fullscreen:state.fullscreen,bar:bar,ms:scrubTime(bar,sx)};
                    state.scrubMs=scrub.ms;scrubGesture=true;dirty=true;wakeControls();return true;
                }
            }
            if (state.mode !== 'player' || state.detail) { revealTouch = touchDown = false; return false; }
            if (phase === 1) {
                revealTouch = state.controlsVisible === false; touchDown = true; wakeControls();
            } else if (phase === 3) { touchDown = false; wakeControls(); }
            else if (phase === 2) wakeControls();
            const consumed = revealTouch;
            if (phase === 3) revealTouch = false;
            return consumed;
        });
        if (ctx.onTap) ctx.onTap(() => wakeControls());
        if (ctx.onBack) ctx.onBack(back);
        if (ctx.onHostBack) ctx.onHostBack(()=>{
            if(state.mode==='home' && state.feedWhich!=='home' && !backStack.length && !state.detail && !state.comments){
                load('home');return;
            }
            if(fullscreenRequested && !state.fullscreen){fullscreen(false);return;}
            back();
        });
        if (ctx.onSwipe) ctx.onSwipe(delta => {
            if (!browsing() || state.detail) return false;
            if (carousel()) {
                if (!state.items.length) return false;
                swipeDistance += delta;
                const steps = Math.trunc(swipeDistance / 60);
                if (!steps) return false;
                swipeDistance -= steps * 60; moveTiles(steps); return true;
            }
            if (Math.abs(delta) < 60 || state.loading) return false;
            const before = state.page; actions.page(delta > 0 ? 1 : -1); return state.page !== before || state.loading;
        });
        ui.onVisible(() => { dirty = true; sync(); });
        if (ui.onFocus) ui.onFocus(() => sync());
        if (settings.onChange) settings.onChange((key, value) => {
            if (key === 'allowVideoInMotion') { state.allowVideoInMotion = value === true; sync(); dirty = true; } if (key === 'autoplay') { state.autoplay = value === true; holdPlayback(); sync(); dirty = true; }
            if (key === 'videoFill') {state.videoFill=value===true;sync();dirty=true;}
        });
        if (ctx.onLayout) ctx.onLayout(() => {cancelScrub();viewportKey='';dirty=true;});
        ctx.loop('VIEW', 4, () => {
            syncNavigation();
            const now = Date.now(); sync();
            comments.tick();
            if(state.volume&&state.volume.until>0&&now>=state.volume.until){state.volume=null;dirty=true;}
            const tile = state.connected && browsing() && !appHidden && !viewHidden && !viewCovered &&
                state.focus && state.focus.indexOf('video:') === 0 ? state.focus.slice(6) : null;
            if (tile !== warmTile) { warmTile=tile; warmSince=now; warmSent=false; }
            if (tile && !warmSent && now-warmSince >= 1000) {
                warmSent=true;
                link.send({cmd:'prefetch',id:tile});
            }
            if (pending && now - pending.at > 65000) {
                failFeed('VK не ответил. Проверьте подключение и повторите запрос.');clientFailure('UI_TIMEOUT',state.error);
            }
            if (authAt && now - authAt > 30000) {
                authAt = 0; state.authBusy = false; state.auth = { state: 'error', error: 'VK не ответил. Повторите вход после восстановления связи.' }; dirty = true;
                clientFailure('UI_TIMEOUT',state.auth.error);
                if (state.mode === 'profile') focus('auth:start');
            }
            if (state.authUntil && state.authUntil <= now && ['waiting', 'code_required'].indexOf(state.auth.state) >= 0) {
                authGeneration++; state.auth = { state: 'expired' }; state.authUntil = 0; dirty = true;
                if (state.mode === 'profile') focus('auth:start');
            }
            if (cacheAt && now - cacheAt > 20000) { cacheAt = 0; state.cache = { error: 'Нет ответа. Повторите очистку.' };clientFailure('UI_TIMEOUT',state.cache.error); dirty = true; }
            if (state.remoteAt && now - state.remoteAt > 20000) {
                state.remoteAt = 0; state.remote = { error: 'Страница телефона не ответила. Обновите QR-код.' };clientFailure('UI_TIMEOUT',state.remote.error); dirty = true;
            }
            if (now - lastClock > 1000) {
                lastClock = now;
                const authRemaining = Math.max(0, Math.ceil((state.authUntil - now) / 1000)) || 0;
                const remoteRemaining = Math.max(0, Math.ceil((state.remoteUntil - now) / 1000)) || 0;
                if ((state.mode === 'profile' && authRemaining !== state.authRemaining) ||
                        (state.mode === 'phone' && remoteRemaining !== state.remoteRemaining)) dirty = true;
                state.authRemaining = authRemaining;
                state.remoteRemaining = remoteRemaining;
            }
            if (dirty || !last) {
                dirty = false;
                if (browsing() && !state.detail) state.items.slice(firstTile(), firstTile() + 4).forEach(item => {
                    if (item.thumbnail && !state.thumbs[item.id] && (!thumbnailRequests.has(item.id) || now - thumbnailRequests.get(item.id) > 30000)) {
                        thumbnailRequests.set(item.id, now); link.send({ cmd: 'thumb', id: item.id });
                    }
                });
                const placement=ctx.display && ctx.display.place;
                const height=placement && placement.pageHeight && ctx.display.active && ctx.display.active('VIEW') ?
                    placement.pageHeight : 520;
                try{last = View.draw(ctx.canvas(1600, height), state, actions);}
                catch(e){clientFailure('UI_RENDER',e);throw e;}
                if (focusNext && ctx.focus) { const key = focusNext; focusNext = null; ctx.focus(key); }
            }
            try{
                const result=ui.image('VIEW_GFX', last);
                return result && typeof result.then==='function'?result.catch(e=>{clientFailure('UI_HMI',e);throw e;}):result;
            }catch(e){clientFailure('UI_HMI',e);throw e;}
        });
        function reportView(value){
            if(value==='hidden' || value==='covered')focusIntent++;
            // A stopped player can return from HOME before another track starts.
            const foreground=(value==='visible' || value==='focused') && !appHidden && !viewHidden && !viewCovered &&
                !(ui.entry && ui.entry.closed) && ui.isVisible('VIEW') && !!ui.hasFocus && ui.hasFocus('VIEW');
            if(state.connected && (foreground || state.player.state==='playing' || value==='hidden' || value==='covered'))
                link.send({cmd:'background_view',value:value});
        }
        if (ctx.app && ctx.app.on) {
            ctx.app.on('shutdown',()=>volume.close());
            ctx.app.on('changeVisibility', ev => { if (ev && typeof ev.visible === 'boolean') {appHidden = !ev.visible;sync();reportView(appHidden?'hidden':'visible');} });
        }
        if (ctx.onHostBack) {
            ui.onVisible((name,on)=>{
                if(!ui.embedded || name!=='VIEW')return;
                viewHidden=!on;
                if(on){appHidden=false;viewCovered=false;}
                sync();reportView(on?'visible':'hidden');
            });
            ui.onFocus((name,on)=>{
                if(!ui.embedded || name!=='VIEW')return;
                viewCovered=!on;sync();reportView(on?'focused':'covered');
            });
        }
        if (ui.comp) {
            const screen = ui.comp('VIEW');
            if (screen && screen.on) {
                screen.on('visible', ev => {
                    if (ui.embedded || !ev || typeof ev.visible !== 'boolean') return;
                    viewHidden = !ev.visible;
                    if (ev.visible) { appHidden = false; viewCovered = false; }
                    reportView(viewHidden?'hidden':'visible');
                    sync();
                });
                screen.on('focus', ev => { if (!ui.embedded && ev && typeof ev.focus === 'boolean') {viewCovered = !ev.focus;sync();reportView(viewCovered?'covered':'focused');} });
            }
        }
        skipInput.listen(ctx, command => {
            if (appHidden || viewHidden || (viewCovered && !spelling && !ui.isVisible('SETTINGS')) || ui.entry && ui.entry.closed) {
                if (state.connected && state.player.state==='playing' && knownPlayerId===state.player.id && Number.isInteger(state.player.generation))
                    link.send({cmd:'background_skip',direction:command,id:knownPlayerId,generation:state.player.generation});
                return;
            }
            if (viewCovered || ui.entry && ui.entry.closed || spelling || !state.connected || !ui.isVisible('VIEW') || ui.isVisible('SETTINGS') ||
                !ui.hasFocus || !ui.hasFocus('VIEW') || ui.topScreen && ui.topScreen() !== 'VIEW' ||
                !knownPlayerId || knownPlayerId !== state.player.id ||
                ['playing', 'paused', 'preparing'].indexOf(state.player.state) < 0) return;
            link.send({cmd: command, id: knownPlayerId});
        }).catch(error => {clientFailure('UI_INPUT',error);log.warn('Кнопки переключения треков: ' + error.message);});
        link.connect();
    }
});
