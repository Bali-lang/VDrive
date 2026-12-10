'use strict';
const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));

function durationTolerance(media) {
    return Math.max(100, Math.min(1000, (media.frameMs || 26.2) * 4));
}
function changeEvidence(before, media, value, tolerance, pathKnown, stopped) {
    if (pathKnown && before.path && before.path !== media.path && !before.pendingPath) return 'path';
    if (before.pendingDuration) return '';
    if (stopped) return 'STOP/PLAY';
    const old = before.clock;
    if (!old || !Number.isFinite(old.total) || old.total <= 0) return '';
    // The uncertainty intervals of the old and expected totals must be disjoint.
    if (Math.abs(old.total - media.durationMs) > 2 * tolerance && Math.abs(old.total - value.total) > tolerance) return 'duration';
    if (before.state === 'PLAYER_STATE_PLAY' && Number.isFinite(old.elapsed) && old.elapsed <= old.total &&
        value.elapsed + tolerance < old.elapsed) return 'clock reset';
    return '';
}

// playFile ACK is only acceptance. Require two fresh, progressing getter clocks,
// the fragment's duration, and a fresh PLAY state. Notifications are never proof.
async function confirmStart(audio, media, current, options, log, before) {
    const nativeSeek=media.nativeSeek===true;
    const window = Math.max(50, Number(nativeSeek?options.nativeSeekWaitMs:options.audioStartWaitMs) || (nativeSeek?2000:5000));
    const configured = Number(options.audioSeekPollMs);
    const interval = Math.max(5, configured || 25);
    const end = Date.now() + window, tolerance = durationTolerance(media);
    let stopped = before && before.state === 'PLAYER_STATE_STOP';
    let confirmedChange = '';
    let previous = null, last = null, pollMs = interval;
    let readPath = audio.pathKnown || audio.hasPath;
    log('audio start: target=' + Math.round(media.targetMs) + ' offset=' + Math.round(media.offsetMs) +
        ' duration=' + Math.round(media.durationMs) + ' preroll=' + Math.round(media.prerollMs || 0));
    do {
        if (!current()) return null;
        try {
            const state = await audio.currentState();
            if (!current()) return null;
            if (state === 'PLAYER_STATE_STOP') stopped = true;
            const value = await audio.currentTime();
            if (!current()) return null;
            if(!configured)pollMs=last && value && last.elapsed===value.elapsed?Math.min(100,pollMs*2):interval;
            last = value;
            const minimum=nativeSeek?Math.max(0,media.targetMs-250):0;
            const maximum=nativeSeek?Math.min(media.durationMs,media.targetMs+window+500):Math.min(media.durationMs,4000);
            let matches = state === 'PLAYER_STATE_PLAY' && value && Number.isFinite(value.elapsed) && value.elapsed >= minimum &&
                value.elapsed < maximum && Number.isFinite(value.total) &&
                Math.abs(value.total - media.durationMs) <= tolerance;
            if(matches && readPath){
                try{
                    const path=await audio.currentPath();
                    if(!current())return null;
                    if(path && !audio.pathKnown){audio.pathKnown=true;previous=null;confirmedChange='';}
                    if(path===null||audio.pathKnown)matches=path===media.path;
                }catch(e){
                    if(audio.pathKnown)throw e;
                    readPath=false; // Optional descriptor with no working getter on this unit.
                }
                if(!current())return null;
            }
            if (!matches || (previous && value.elapsed < previous.elapsed)) confirmedChange = '';
            const seekConfirmed=nativeSeek&&audio.nativeSeekMatches&&audio.nativeSeekMatches(media);
            const evidence = matches && (seekConfirmed?'native seek position':before&&changeEvidence(before,media,value,tolerance,audio.pathKnown,stopped));
            const valid = matches && (!nativeSeek||seekConfirmed) && (!before || confirmedChange || evidence);
            if (valid && previous && value.elapsed > previous.elapsed && value.elapsed - previous.elapsed <= Date.now() - previous.at + 400) {
                // Preserve the observed transition while the new file plays its MP3 preroll.
                if (before && !confirmedChange) confirmedChange = evidence;
                if (value.elapsed + media.offsetMs >= media.targetMs-(nativeSeek?250:0)) {
                    log('audio start: confirmed native=' + value.elapsed + '/' + value.total +
                        ' logical=' + Math.round(value.elapsed + media.offsetMs) + ' target=' + Math.round(media.targetMs) +
                        (before ? ' replacement=' + confirmedChange : ''));
                    return value;
                }
            }
            if (!valid) previous = null;
            else if (!previous || value.elapsed !== previous.elapsed) previous = {elapsed:value.elapsed,at:Date.now()};
        } catch (error) { previous = null; confirmedChange = ''; log('audio start: getter ' + error.message); }
        await sleep(pollMs);
    } while (Date.now() < end && current());
    if (!current()) return null;
    log('audio start: rejected target=' + Math.round(media.targetMs) + ' native=' + JSON.stringify(last) +
        (before ? ' previous=' + JSON.stringify(before.clock) + ' replacement=' + (confirmedChange || 'unconfirmed') : ''));
    throw new Error('BMW не подтвердил запуск: цель ' + Math.round(media.targetMs) +
        ' мс, часы фрагмента ' + (last ? last.elapsed + '/' + last.total : 'недоступны') +
        ', смещение ' + Math.round(media.offsetMs) + ' мс');
}

module.exports = { confirmStart, durationTolerance };
