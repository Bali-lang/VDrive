'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
// Root owns account state; UI events contain neither bearer tokens nor auth hashes.
const fs = require('fs'), path = require('path');

function readCredential(file) {
    try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > 65536) return null;
        const credential = JSON.parse(fs.readFileSync(file, 'utf8'));
        return credential && typeof credential.token === 'string' && credential.token.length > 0 && credential.token.length <= 16000 ? credential : null;
    } catch (error) { return null; }
}
function saveCredential(file, credential) {
    const temporary = file + '.tmp.' + process.pid + '.' + require('crypto').randomBytes(6).toString('hex');
    const fd = fs.openSync(temporary, 'wx', 0o600);
    try {
        try { fs.writeFileSync(fd, JSON.stringify(credential)); fs.fsyncSync(fd); }
        finally { fs.closeSync(fd); }
        fs.renameSync(temporary, file);
    } finally {
        try { fs.unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
}

class Account {
    constructor(options) {
        this.o = options;
        this.cred = readCredential(options.file);
        this.pending = null;
        this.generation = 0;
        this.state = this.cred ? 'signed_in' : 'signed_out';
        this.error = '';
        if (this.cred) this.o.save(this.cred);
    }
    status() {
        const result = {ev:'auth', state:this.state};
        if (this.cred) result.name = this.cred.name || '';
        if (this.pending) {
            result.url = this.pending.url;
            result.expires = Math.max(0, Math.ceil((this.pending.until - Date.now()) / 1000));
        }
        if (this.error) result.error = this.error;
        return result;
    }
    say() { this.o.emit(this.status()); }
    clearPending() {
        this.generation++;
        clearTimeout(this.timer); clearTimeout(this.deadline);
        this.pending = null;
    }
    close() { this.clearPending(); }
    cancel() {
        this.clearPending(); this.error = '';
        this.state = this.cred ? 'signed_in' : 'cancelled';
        this.say();
    }
    async start() {
        if (this.cred) { this.state = 'signed_in'; return this.say(); }
        this.clearPending();
        const generation = this.generation;
        this.state = 'starting'; this.error = ''; this.say();
        try {
            const result = await this.o.request('auth_start', {device_name:'VDrive MGU'});
            if (generation !== this.generation) return;
            if (!result || !result.session || !/^https:\/\/(?:qr\.vk\.ru|id\.vk\.(?:ru|com))\//.test(result.url || ''))
                throw new Error('VK не выдал QR-код');
            const expires = Math.min(600, Math.max(1, Number(result.expires) || 180));
            const pending = {generation:generation, url:result.url, session:result.session, until:Date.now()+expires*1000};
            this.pending = pending; this.state = 'waiting'; this.say();
            this.deadline = setTimeout(() => {
                if (this.pending !== pending) return;
                this.clearPending(); this.state = 'expired'; this.error = ''; this.say();
            }, expires*1000);
            if (this.deadline.unref) this.deadline.unref();
            this.schedule(pending);
        } catch (error) {
            if (generation !== this.generation) return;
            this.clearPending(); this.state = 'error'; this.error = error.message; this.say();
        }
    }
    schedule(pending) {
        clearTimeout(this.timer);
        if (!this.active(pending) || pending.codeBusy) return;
        this.timer = setTimeout(() => this.poll(pending), this.o.pollMs || 2500);
        if (this.timer.unref) this.timer.unref();
    }
    active(pending) {
        if (!pending || this.pending !== pending) return false;
        if (Date.now() < pending.until) return true;
        this.clearPending(); this.state = 'expired'; this.error = ''; this.say();
        return false;
    }
    poll(pending) {
        if (!this.active(pending) || pending.codeBusy) return Promise.resolve();
        if (pending.polling) return pending.polling;
        clearTimeout(this.timer);
        pending.polling = this.pollOnce(pending).then(() => {
            pending.polling = null;
            if (this.pending === pending) this.schedule(pending);
        });
        return pending.polling;
    }
    async pollOnce(pending) {
        try {
            const result = pending.credential ? {state:'signed_in',credential:pending.credential} :
                await this.o.request('auth_poll', {session:pending.session});
            await this.accept(pending, result);
        } catch (error) {
            this.failure(pending, error, false);
        }
    }
    async accept(pending, result) {
        if (!this.active(pending)) return;
        if (!result || ['signed_in','waiting','code_required','cancelled','expired'].indexOf(result.state) < 0)
            throw Object.assign(new Error('VK вернул непонятный ответ. Обновите QR-код.'), {vkCode:3});
        if (result.state === 'signed_in') {
            const candidate = result.credential;
            if (!candidate || typeof candidate.token !== 'string' || !candidate.token || candidate.token.length > 16000)
                throw Object.assign(new Error('VK не выдал сессию. Обновите QR-код.'), {vkCode:3});
            // Either polling or code validation may return a one-use grant.
            pending.credential = candidate;
            const profile = await this.o.request('profile', {}, candidate);
            if (!this.active(pending)) return;
            const credential = Object.assign({token:candidate.token, saved_at:Date.now()}, profile);
            ['expires_in','refresh_token','device_id'].forEach(key => {
                if (candidate[key] !== undefined) credential[key] = candidate[key];
            });
            saveCredential(this.o.file, credential);
            this.cred = credential; this.clearPending();
            this.state = 'signed_in'; this.error = '';
            this.o.save(credential); this.o.changed(); this.say(); return;
        }
        if (result.state === 'cancelled' || result.state === 'expired') {
            this.clearPending(); this.state = result.state; this.error = ''; this.say(); return;
        }
        const keepError = this.state === 'code_required' && result.state === 'code_required';
        this.state = result.state;
        if (!keepError) this.error = '';
        this.say();
    }
    failure(pending, error, codeRequest) {
        if (!this.active(pending)) return;
        if ([3,7,15].indexOf(error.vkCode) >= 0 || error.vkCode === 100 && (!codeRequest || pending.credential)) {
            this.clearPending(); this.state = 'error';
        } else if ([5,1114,1116,1117].indexOf(error.vkCode) >= 0) {
            this.clearPending(); this.state = 'expired';
        } else if (pending.credential) this.state = 'waiting';
        else if (codeRequest) this.state = 'code_required';
        // Network errors retain the attempt and any already received grant.
        this.error = error.message; this.say();
    }
    async code(code) {
        const pending = this.pending;
        if (!this.active(pending)) return;
        if (pending.codeBusy || this.state !== 'code_required') return;
        if (typeof code !== 'string' || !/^\d{4,10}$/.test(code)) {
            this.error = 'Введите код подтверждения от VK'; return this.say();
        }
        pending.codeBusy = true;
        clearTimeout(this.timer);
        try {
            // A poll already in flight must finish before validating a code.
            if (pending.polling) await pending.polling;
            if (!this.active(pending) || this.state !== 'code_required') return;
            this.state = 'waiting'; this.error = ''; this.say();
            const result = await this.o.request('auth_code', {session:pending.session, code:code});
            await this.accept(pending, result);
        } catch (error) {
            this.failure(pending, error, true);
        } finally {
            pending.codeBusy = false;
            if (this.pending === pending) this.schedule(pending);
        }
    }
    async signOut(message) {
        this.clearPending(); this.cred = null;
        try { fs.unlinkSync(this.o.file); } catch (error) { if (error.code !== 'ENOENT') throw error; }
        this.o.save(null); this.o.changed();
        this.state = 'signed_out'; this.error = message || ''; this.say();
        await this.o.stop();
    }
    invalidate(token) {
        if (!this.cred || token !== this.cred.token) return;
        return this.signOut('Сессия VK истекла. Войдите заново.');
    }
}

module.exports = {Account, readCredential};
