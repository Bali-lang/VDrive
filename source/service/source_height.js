'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Read the source picture at the decoder clock. A cached Annex B file can
// contain several DASH representations. Neither the viewport nor the most
// recently downloaded segment describes what is on screen.
const fs = require('fs'), path = require('path');
const HEADER = 32, RECORD = 17, BLOCK = 128;
const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;

function read(fd, size, at) {
    const bytes = Buffer.alloc(size);
    if (fs.readSync(fd, bytes, 0, size, at) !== size) throw Error('incomplete media');
    return bytes;
}

// ITU-T H.264, sequence_parameter_set_data and frame cropping (7.3.2.1.1).
function spsHeight(nal) {
    const data = [];
    for (let i = 0; i < nal.length; i++) {
        if (i >= 2 && nal[i] === 3 && nal[i-1] === 0 && nal[i-2] === 0) continue;
        data.push(nal[i]);
    }
    let bit = 0;
    function bits(n) {
        if (bit + n > data.length * 8) throw Error('incomplete SPS');
        let value = 0;
        while (n--) { value = value * 2 + ((data[bit >> 3] >> (7 - (bit & 7))) & 1); bit++; }
        return value;
    }
    function ue() {
        let zeros = 0;
        while (!bits(1)) if (++zeros > 30) throw Error('invalid SPS');
        return Math.pow(2, zeros) - 1 + bits(zeros);
    }
    function se() { const n = ue(); return n % 2 ? (n + 1) / 2 : -n / 2; }
    const profile = bits(8);
    bits(16); ue(); // constraints, level, SPS ID
    let chroma = 1;
    if ([44,83,86,100,110,118,122,128,134,135,138,139,144,244].includes(profile)) {
        chroma = ue();
        if (chroma > 3) throw Error('invalid chroma');
        const separate = chroma === 3 && bits(1);
        ue(); ue(); bits(1);
        if (bits(1)) {
            const lists = chroma === 3 ? 12 : 8;
            for (let i = 0; i < lists; i++) if (bits(1)) {
                let last = 8, next = 8;
                for (let j = 0; j < (i < 6 ? 16 : 64); j++) {
                    if (next) next = (last + se() + 256) % 256;
                    if (next) last = next;
                }
            }
        }
        if (separate) chroma = 0;
    }
    ue();
    const order = ue();
    if (order === 0) ue();
    else if (order === 1) {
        bits(1); se(); se();
        const count = ue();
        if (count > 255) throw Error('invalid POC');
        for (let i = 0; i < count; i++) se();
    } else if (order !== 2) throw Error('invalid POC');
    ue(); bits(1); ue();
    const mapRows = ue() + 1, frameOnly = bits(1), field = 2 - frameOnly;
    if (!frameOnly) bits(1);
    bits(1);
    let height = mapRows * 16 * field;
    if (bits(1)) {
        ue(); ue();
        height -= (ue() + ue()) * (chroma === 1 ? 2 : 1) * field;
    }
    if (height < 1 || height > 8192) throw Error('invalid picture height');
    return height;
}

// A recovery-point keyframe may reuse the previous SPS. Zero denotes an
// actual slice without an SPS, so the caller may inspect an earlier keyframe.
function accessHeight(bytes) {
    const start = Buffer.from([0,0,1]);
    let height = 0, prefix = bytes.indexOf(start);
    while (prefix >= 0) {
        const at = prefix + 3, next = bytes.indexOf(start, at + 1), type = bytes[at] & 31;
        if (type === 1 || type === 5) return height;
        if (type === 7) {
            const h = spsHeight(bytes.slice(at + 1, next < 0 ? bytes.length : next));
            if (height && h !== height) throw Error('ambiguous SPS');
            height = h;
        }
        prefix = next;
    }
    throw Error('incomplete access unit');
}

function atPosition(dir, ms) {
    if (typeof dir !== 'string' || !Number.isFinite(ms) || ms < 0) return null;
    const fds = [];
    function open(name) {
        const fd = fs.openSync(path.join(dir, name), flags);
        fds.push(fd);
        if (!fs.fstatSync(fd).isFile()) throw Error('not a regular file');
        return fd;
    }
    try {
        if (!fs.lstatSync(dir).isDirectory()) return null;
        const index = open('index.bin'), head = read(index, HEADER, 0);
        if (head.toString('ascii', 0, 4) !== 'MGYI' || head.readUInt16LE(4) !== 1) return null;
        const count = Math.min(head.readUInt32LE(16), Math.floor((fs.fstatSync(index).size - HEADER) / RECORD));
        if (count <= 0) return null;
        const blocks = new Map();
        function row(i) {
            const base = i - i % BLOCK;
            if (!blocks.has(base)) {
                // Bound work per decoder update even on a corrupt index or an unusually long GOP.
                if (blocks.size >= 64) throw Error('index search limit');
                blocks.set(base, read(index, Math.min(BLOCK, count-base)*RECORD, HEADER+base*RECORD));
            }
            const start = (i-base)*RECORD;
            return blocks.get(base).slice(start,start+RECORD);
        }
        const pts = i => row(i).readUInt32LE(0), key = i => row(i)[16] !== 0;
        let lo = 0, hi = count-1;
        // B-frames can reorder PTS. Bisection locates the neighborhood only.
        // Check the consecutive keyframe boundaries on both sides of the clock.
        while (lo < hi) {
            const mid = Math.floor((lo+hi+1)/2);
            if (pts(mid) <= ms) lo = mid; else hi = mid-1;
        }
        let current = lo;
        while (current >= 0 && (!key(current) || pts(current) > ms)) current--;
        if (current < 0) return null;
        let until = pts(current);
        for (let i = current+1; i < count; i++) {
            const t = pts(i);
            if (key(i)) {
                if (t > ms) { until = t; break; }
                current = i;
            }
            until = Math.max(until,t+1);
        }
        let video;
        try { video = open('video.h264'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; video = open('video.h264.part'); }
        for (let i = current, attempts = 0; i >= 0; i--) {
            if (!key(i)) continue;
            if (++attempts > 8) return null;
            const rec = row(i), offset = rec.readUInt32LE(4) + rec.readUInt32LE(8)*0x100000000;
            if (!Number.isSafeInteger(offset)) return null;
            const height = accessHeight(read(video, Math.min(16384,rec.readUInt32LE(12)), offset));
            if (height) return {height, start:pts(current), until};
        }
    } catch (error) { /* Incomplete, replaced or unsupported media: leave the label empty. */ }
    finally { fds.forEach(fd => { try { fs.closeSync(fd); } catch (error) { /* closed */ } }); }
    return null;
}

module.exports = {atPosition};
