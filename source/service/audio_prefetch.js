'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const fs = require('fs');
const path = require('path');

// A single private, replaceable slot. Playback never waits for a speculative worker.
module.exports = function audioPrefetch(d, known, playable) {
    let slot = null, checked = false;
    function remove(dir) {
        try { d.rmTree(dir); } catch (error) { d.log('audio prefetch cleanup: ' + error.message); }
    }
    function clear() {
        const old = slot;
        slot = null;
        if (!old) return;
        clearTimeout(old.timer);
        if (old.child) old.child.kill('SIGKILL');
        remove(old.dir);
    }
    function request(id, backgroundReady) {
        const item = known(id);
        if (!item || item.is_live || item.upcoming || item.playable === false ||
                !(item.duration_s > 0 && item.duration_s <= 600) || ((d.fetcher || d.preparing) && !backgroundReady) ||
                (d.cur && d.cur.id === id) || (slot && slot.id === id)) return;
        if (playable(path.join(d.opts.cacheDir, id))) return;
        clear();
        let dir;
        try {
            d.checkCacheDir();
            if (!checked) {
                fs.readdirSync(d.opts.cacheDir).filter(n => /^\.vod-audio-[A-Za-z0-9]{6}$/.test(n))
                    .forEach(n => remove(path.join(d.opts.cacheDir, n)));
                checked = true;
            }
            dir = fs.mkdtempSync(path.join(d.opts.cacheDir, '.vod-audio-'));
            d.chownFetch(dir);
            const child = d.spawnFetchUid(d.opts.fetcher, ['prepare-audio', '--height', '720', '--', id, dir]);
            const work = slot = {id, dir, child};
            work.timer = setTimeout(() => child.kill('SIGKILL'), 12000);
            // Signed manifest URLs stay in this one private in-memory slot.
            let received=0, response='';
            child.stdout.setEncoding('utf8');
            child.stdout.on('data',chunk=>{
                received+=Buffer.byteLength(chunk);
                if(received<=32768)response+=chunk;else response='';
            });
            child.stderr.resume();
            const finish = () => {
                clearTimeout(work.timer);
                work.child = null;
                if(slot===work && response){
                    try{
                        const m=JSON.parse(response);
                        if(m.ev==='prepared' && m.lookup && m.lookup.id===id)
                            work.lookup={value:m.lookup,at:Date.now()};
                    }catch(e){/* The audio itself can still be used. */}
                }
                if (slot === work && !fs.existsSync(path.join(dir, 'identity.json'))) remove(dir);
            };
            child.once('error', finish);
            child.once('close', finish);
        } catch (error) {
            if (dir) remove(dir);
            d.log('audio prefetch unavailable: ' + error.message);
        }
    }
    function prepared(id) {
        return slot && slot.id === id && fs.existsSync(path.join(slot.dir, 'identity.json')) ? slot.dir : null;
    }
    function starting(id) {
        if (slot && !prepared(id)) clear();
    }
    function lookup(id) {
        const entry=slot && slot.id===id && slot.lookup;
        return entry && Date.now()-entry.at<600000 ? entry.value : null;
    }
    return {clear, request, prepared, starting, lookup};
};
