'use strict';
// A successful BMW setTime reply does not guarantee that its decoder sought.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function confirmSeek(audio, target, current, options, log) {
    const tries = Math.min(5, Math.max(1, Math.floor(Number(options.audioSeekAttempts) || 3)));
    const window = Math.max(20, Number(options.audioSeekWaitMs) || 3000);
    const interval = Math.max(5, Number(options.audioSeekPollMs) || 100);
    let last = null;
    let premature = null;
    for (let attempt = 1; attempt <= tries; attempt++) {
        if (!current()) return null;
        log('audio position: seek ' + target + ', attempt ' + attempt);
        const traced = audio.seek.reportsDispatch === true;
        let requestedAt = traced ? null : Date.now();
        try { await audio.seek(target, () => { requestedAt = Date.now(); }); }
        catch (error) { log('audio position: setTime ' + error.message); }
        if (traced && requestedAt === null) continue;
        const end = Date.now() + window;
        do {
            if (!current()) return null;
            try {
                const value = await audio.currentTime();
                if (!current()) return null;
                if (value && Number.isFinite(value.elapsed) && value.elapsed >= 0 && Number.isFinite(value.total) &&
                        value.total > 1 && value.elapsed <= value.total) {
                    last = value.elapsed;
                    // The getter may arrive after playback has advanced. Use
                    // its actual clock for video instead of rewinding again.
                    const advanced = traced ? Math.max(1500, Date.now() - requestedAt + 250) : 1500;
                    const repeated = premature && premature.elapsed === value.elapsed && premature.total === value.total;
                    if (value.elapsed >= target - 250 && value.elapsed <= target + advanced && !repeated) {
                        log('audio position: confirmed ' + value.elapsed);
                        return value;
                    }
                    if (value.elapsed > target + advanced) premature = {elapsed:value.elapsed,total:value.total};
                }
            } catch (error) { log('audio position: read ' + error.message); }
            if (Date.now() >= end) break;
            await sleep(interval);
        } while (current());
    }
    if (!current()) return null;
    throw new Error('Аудиоплеер не подтвердил перемотку: нужно ' + target + ' мс, получено ' + (last === null ? 'нет позиции' : last + ' мс'));
}

module.exports = { confirmSeek: confirmSeek };
