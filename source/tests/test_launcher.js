'use strict';
const assert = require('assert');
const enableEntry = require('../kit/runtime/launcher').enableEntry;

(async () => {
    const uuid = 'vk-ride-entry', state = {id: 1};
    let initialized = false, enabled = false, mapped = null, opened = null;
    const entry = {
        getDescription: () => ({uuid: uuid}),
        async init() { initialized = true; },
        async setAvailability(value) {
            assert(initialized);
            assert.strictEqual(mapped, state, 'the state must exist when the launcher becomes available');
            enabled = value === 'ENABLED';
        }
    };
    const app = {getEntryPoints: () => [
        {getDescription: () => ({uuid: 'another-app'}), init() { throw new Error('foreign entry touched'); }}, entry
    ]};
    const rhmi = {async mapEntryState(id, target) { assert.strictEqual(id, uuid); mapped = target; }};
    const controllerPress = () => { if (enabled) opened = mapped; };
    controllerPress(); assert.strictEqual(opened, null);
    await enableEntry(app, rhmi, uuid, state);
    controllerPress(); assert.strictEqual(opened, state);
    mapped = null;
    await enableEntry({}, rhmi, uuid, state);
    assert.strictEqual(mapped, state, 'older SDKs keep their state mapping');
    console.log('PASS: manager entry becomes enabled with a mapped state; foreign entries stay untouched; older SDKs remain compatible');
})().catch(error => { console.error(error); process.exitCode = 1; });
