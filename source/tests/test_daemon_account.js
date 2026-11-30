'use strict';
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const EventEmitter = require('events');
const create = require('../service/daemon').create;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vk-account-integration-'));
const qr = {url:'https://qr.vk.ru/ca?q=test-only',expires:180,session:{token:'guest-test-only',hash:'hash-test-only'}};
function client() {
    const c = new EventEmitter(); c.setEncoding = () => {}; c.write = () => {};
    c.destroy = () => c.emit('close'); return c;
}
function player(name, backend) {
    const d = create({root:path.join(root,name),wireguardInstalled:false,backend,
        player:{noSetuid:true,log:() => {}}});
    d.audio.release = async () => {}; d.rc.off = async () => {}; d.pos = {};
    return d;
}
(async () => {
    let finishStart;
    const d = player('early-close', () => new Promise(resolve => { finishStart = resolve; }));
    const c = client(); d.onClient(c);
    const start = d.onLine(JSON.stringify({cmd:'auth_start'}));
    assert.strictEqual(d.account.state,'starting');
    c.emit('close'); finishStart(qr); await start;
    assert.strictEqual(d.account.pending,null,'closed app must not start polling a late QR');
    assert.strictEqual(d.account.state,'cancelled');

    let finishFeed;
    const signed = player('private-feed', async (method, data, credential) => {
        if (method === 'auth_start') return qr;
        if (method === 'auth_poll') return {state:'signed_in',credential:{token:'account-test-only',user_id:5}};
        if (method === 'profile') {
            assert.strictEqual(credential.token,'account-test-only');
            return {user_id:5,name:'Test User'};
        }
        return new Promise(resolve => { finishFeed = resolve; });
    });
    const events = []; signed.emit = e => events.push(e);
    await signed.onLine(JSON.stringify({cmd:'auth_start'}));
    await signed.account.poll(signed.account.pending);
    const stateFile = path.join(root,'private-feed/state/vk-account.json');
    assert(fs.existsSync(stateFile));
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(root,'private-feed/conf/config.json'))).token,'account-test-only');
    const feed = signed.onLine(JSON.stringify({cmd:'feed',which:'subscriptions'}));
    await signed.onLine(JSON.stringify({cmd:'sign_out'}));
    finishFeed({items:[{vk_id:'-5_1',title:'Private result'}],next:null}); await feed;
    assert(!events.some(e => e.ev === 'feed'),'private request finishing after logout must be discarded');
    assert(!fs.existsSync(stateFile));
    assert(!JSON.parse(fs.readFileSync(path.join(root,'private-feed/conf/config.json'))).token);
    assert(!JSON.stringify(events).includes('account-test-only'));
    console.log('PASS: closing during QR creation cancels late login; logout removes persisted credentials and discards pending private feeds');
})().catch(error => { console.error(error); process.exitCode=1; })
.finally(() => fs.rmSync(root,{recursive:true,force:true}));
