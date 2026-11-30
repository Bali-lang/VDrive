'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const CENTER = 'de.bmw.infotainment.controlelements.CenterStack';
const FIELD = 'statusPushButtonSkip';
const NEUTRAL = 'KEINE_AKTION';
const DIRECTIONS = {
    TASTE_SKIP_MINUS_RECHTS_BETAETIGT: 'next',
    TASTE_SKIP_MINUS_LINKS_BETAETIGT: 'previous'
};

// The getter can complete after a press. It may establish an initial neutral
// baseline, but only a fresh notification can initiate playback control.
async function listen(ctx, send) {
    const signals = ctx.signals;
    if (!signals || !signals.proxy) return;
    const proxy = await signals.proxy(CENTER, '1');
    let available = false, armed = false, firstSample = true, sequence = 0;
    await signals.on(proxy, FIELD, value => {
        sequence++;
        if (!available) return;
        const key = typeof value==='string' ? value : value && value[FIELD];
        const initial=firstSample;
        firstSample=false;
        if (key === NEUTRAL || (key === 'SIGNAL_UNGUELTIG' && (initial || armed))) { armed = true; return; }
        const command = DIRECTIONS[key];
        if (armed && command) { armed = false; send(command); }
        else armed = false;
    }, ctx.log);
    await signals.onAvailable(proxy, on => {
        if (available === on) return;
        available = on;
        const observed = ++sequence;
        armed = false;
        firstSample = true;
        if (on) setImmediate(() => {
            if (observed !== sequence) return;
            proxy.getValue(FIELD, 2500).then(value => {
                const key=typeof value==='string'?value:value && value[FIELD];
                if (observed === sequence) { firstSample=false; armed=key === NEUTRAL || key === 'SIGNAL_UNGUELTIG'; }
            }).catch(() => {});
        });
    });
}

module.exports = { listen: listen };
