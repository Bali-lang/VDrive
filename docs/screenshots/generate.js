'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Render the released view with synthetic data; never connect to a car or account.
// Based on source/tools/preview.js. No application or renderer files are modified.
const fs = require('fs');
const path = require('path');
const source = path.resolve(process.argv[2] || path.join(__dirname, '../../source'));
const output = path.resolve(process.argv[3] || path.join(__dirname, '1.1.1'));
const { Canvas } = require(path.join(source, 'kit/runtime/canvas'));
const { fillPlacement, drawBMWColumn } = require(path.join(source, 'kit/runtime/display'));
const view = require(path.join(source, 'apps/maga_vkvideo/view'));
const pkg = JSON.parse(fs.readFileSync(path.join(source, 'apps/maga_vkvideo/app.json'), 'utf8'));
if (pkg.version !== '1.1.1') throw new Error('These demo fixtures describe VDrive 1.1.1');
fs.mkdirSync(output, { recursive: true });

const noop = () => {};
const actions = {};
['nav', 'musicMix', 'category', 'catsMore', 'play', 'search', 'retry', 'back', 'library', 'page',
    'seek', 'skip', 'toggle', 'restart', 'favorite', 'stop', 'openPlayer', 'channel', 'phone',
    'authStart', 'authCancel', 'authCode', 'logout', 'quality', 'network', 'clearCache',
    'details', 'message', 'detailPage', 'messagePage', 'fullscreen', 'wakeControls',
    'moveTiles', 'more', 'allowMotion', 'zoom', 'autoplayToggle', 'diagnostics'].forEach(key => {
    actions[key] = noop;
});

// Original geometric illustrations, not third-party thumbnails or account data.
function artwork(kind, width) {
    const c = new Canvas(width, width * 9 / 16), k = width / 320;
    const polygon = (points, color) => c.quad(points.map(p => [p[0] * k, p[1] * k]), color);
    const palettes = [
        ['#1b4967', '#d2ab82', '#557c88'], ['#172d55', '#a8bed2', '#4a7388'],
        ['#254949', '#bbc7a8', '#65816c'], ['#30264b', '#a4779b', '#685683']
    ];
    const p = palettes[kind % palettes.length];
    c.gradientRect(0, 0, c.w, c.h, [[0, p[0]], [1, p[1]]]);
    if (kind === 3) {
        for (let i = 0; i < 35; i++) {
            const height = 12 + Math.abs(Math.sin(i * 0.48)) * 55 + Math.abs(Math.cos(i * 0.23)) * 22;
            c.roundRect((25 + i * 8) * k, (90 - height / 2) * k, 3 * k, height * k, 1.5 * k, '#d6c6ed');
        }
        return c;
    }
    c.circle(253 * k, 39 * k, 19 * k, '#f2d4a0');
    c.fillRect(0, 130 * k, c.w, 50 * k, p[2]);
    polygon([[-35, 136], [72, 60], [170, 136]], p[2]);
    polygon([[95, 136], [191, 44], [286, 136]], p[2]);
    polygon([[218, 136], [295, 83], [355, 136]], p[2]);
    polygon([[157, 80], [191, 44], [222, 77]], '#d9e3df');
    if (kind === 1) {
        polygon([[0, 144], [320, 117], [320, 180], [0, 180]], '#608e9c');
        c.line(185 * k, 151 * k, 272 * k, 144 * k, k, '#c2d5cf');
        c.line(59 * k, 166 * k, 152 * k, 158 * k, k, '#adc8c3');
    } else if (kind === 2) {
        [24, 55, 247, 286].forEach((x, i) => {
            const y = 110 + (i % 2) * 21;
            polygon([[x - 18, y + 38], [x, y - 16], [x + 18, y + 38]], '#244a43');
            c.line(x * k, (y + 22) * k, x * k, (y + 55) * k, 3 * k, '#2b4941');
        });
    } else {
        polygon([[115, 180], [188, 114], [204, 114], [246, 180]], '#263844');
        c.line(179 * k, 174 * k, 194 * k, 127 * k, 2 * k, '#e8dcb9');
    }
    return c;
}

const images = {};
const titles = ['Дорога к горам · большое путешествие', 'Побережье с высоты',
    'Тропами заповедного леса', 'Музыка для дальней дороги'];
const items = titles.map((title, i) => {
    const id = 'demo000000' + i;
    images[8 + i] = artwork(i, 640);
    return { id, title, channel: ['Дороги и открытия', 'Мир с высоты', 'О природе', 'Живая музыка'][i],
        owner_id: -42, duration_s: [3600, 1084, 1568, 2052][i], thumbnail: 'demo-only', meta: ['Демо'] };
});
const thumbs = {};
items.forEach((item, i) => { thumbs[item.id] = { pid: 8 + i }; });
const video = artwork(0, 1280);
const base = {
    mode: 'home', feedWhich: 'home', connected: true, loading: false, page: 0, query: '',
    items, thumbs, account: { connected: false, network: 'direct' }, auth: { state: 'signed_out' },
    positions: { demo0000000: { ms: 684000, total: 3600000, done: false },
        demo0000002: { ms: 1560000, total: 1568000, done: true } },
    player: { state: 'idle' }, currentItem: items[0], elapsed: 684000, total: 3600000,
    moving: false, allowVideoInMotion: false, videoVisible: false, controlsVisible: true,
    focus: 'video:demo0000000', quality: 'auto', autoplay: true, libraryWhich: 'history',
    favorites: {}, cache: { bytes: 156800000, free: 8 * 1073741824 }, demo: true, version: pkg.version
};
const playing = {
    state: 'playing', id: items[0].id, title: items[0].title, buffering: false,
    canPrevious: true, canNext: true, sourceHeight: 720
};
const scenarios = {
    home: {},
    music: {
        feedWhich: 'music', focus: 'music:mix',
        items: items.map((item, i) => Object.assign({}, item, {
            title: ['Акустический концерт', 'Музыка кино', 'Джазовый вечер', 'Музыка для дальней дороги'][i],
            channel: 'Живая музыка · демо', thumbnail: 'demo-only'
        })),
        thumbs: items.reduce((all, item) => { all[item.id] = { pid: 11 }; return all; }, {})
    },
    tv: {
        feedWhich: 'tv', catsMore: true, focus: 'category:tv', positions: {},
        items: items.map((item, i) => Object.assign({}, item, {
            title: ['Путешествия · прямой эфир', 'О природе · прямой эфир', 'Культура · прямой эфир', 'Музыка · прямой эфир'][i],
            channel: 'Демо-телеканал', duration_s: 0, is_live: true
        }))
    },
    search: { mode: 'search', feedWhich: 'search', query: 'Путешествия', focus: 'search:input' },
    library: { mode: 'library', feedWhich: 'history', focus: 'library:history' },
    player: { mode: 'player', player: playing, videoVisible: true, focus: 'player:toggle' },
    fullscreen: {
        mode: 'player', player: playing, fullscreen: true, videoFill: true,
        videoVisible: true, focus: 'player:toggle'
    },
    settings: { mode: 'settings', focus: 'quality:auto' }
};

const spec = pkg.screens[0];
const place = fillPlacement({ w: 1920, h: 720 }, spec.contentLeft, spec.safeLeft || 0);
Object.keys(scenarios).forEach(name => {
    const state = Object.assign({}, base, scenarios[name]);
    const cv = new Canvas(Math.ceil((place.w - place.ox) / place.scale), place.pageHeight);
    cv.xf = () => cv;
    cv.own = true;
    cv.place = place;
    cv.target = noop;
    cv.picture = (pid, x, y, w, h) => {
        const src = images[pid];
        if (src) cv.drawImage(src.d, src.w, src.h, x, y, w, h);
    };
    cv.video = (id, x, y, w, h) => {
        const scale = (state.videoFill ? Math.max : Math.min)(w / video.w, h / video.h);
        const iw = video.w * scale, ih = video.h * scale;
        const frame = new Canvas(Math.round(w), Math.round(h));
        frame.drawImage(video.d, video.w, video.h, (w - iw) / 2, (h - ih) / 2, iw, ih);
        cv.drawImage(frame.d, frame.w, frame.h, x, y, w, h);
    };
    view.draw(cv, state, actions);
    const frame = new Canvas(place.w, place.h);
    frame.clear('#06080c');
    frame.drawImage(cv.d, cv.w, cv.h, cv.fullscreenVideo ? 0 : place.ox, place.oy,
        cv.w * place.scale, cv.h * place.scale);
    if (!cv.fullscreenVideo) drawBMWColumn(frame, place.touchX, place.h, spec.bg);
    fs.writeFileSync(path.join(output, name + '.png'), frame.png(9));
});
console.log(Object.keys(scenarios).length + ' demo screenshots, VDrive ' + pkg.version);
