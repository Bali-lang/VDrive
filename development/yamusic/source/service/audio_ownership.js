'use strict';
// SPDX-License-Identifier: GPL-3.0-or-later
const AudioChannel=require('./mga_audio').AudioChannel;
function install(player,options){
    options=options||{};
    const channel=options.channel||new AudioChannel(Object.assign({app:'yadrive'},options)),a=player.audio;
    player.o.mgaAudio=channel;a.opts.mgaAudio=channel;
    async function snapshot(){
        await a.init();const rows=await a.manager.connections(),state=await a.currentState();
        const file=a.hasPath?await a.currentPath():null;return {rows,state,file};
    }
    channel.bind({snapshot,
        owns:async()=>!!(a.file&&await a.ownsPlayback()),
        adoptable:async (s,current)=>{
            if(a.file&&await a.ownsPlayback())return true;
            const active=s.rows.filter(r=>r.sourceID===1046&&[4,'CS_DISCONNECTED'].indexOf(r.connectionState)<0);
            if(active.length===1)return a.borrowableIdle(active[0].mainConnectionID,current);
            a.diagnostic({stage:'admission',admission:'route',count:active.length});return false;
        },
        lost:reason=>{
            if(player.volumePause)player.volumePause.cancel();
            player.invalidate();a.forget();player.media=null;player.nativeClock=null;
            player.state=player.item()?'paused':'idle';player.buffering=false;player.error='';player.pausedBy='lost_owner';player.emit();
            player.drainWorkers().catch(()=>{});player.o.log('native audio: '+reason+'; local pause, no reacquire');
        },
        release:async()=>{if(player.volumePause)player.volumePause.cancel();player.pausedBy='handoff';await player.releaseForHandoff();},
        released:()=>{player.pausedBy='handoff';a.forget();},
        rollback:async()=>{
            const id=a.connId,unclaimed=a.manager.borrowedIdle&&!a.file;await a.release();
            const rows=await a.manager.connections();
            if(id!==null&&rows.some(r=>r.mainConnectionID===id&&[4,'CS_DISCONNECTED'].indexOf(r.connectionState)<0)&&
                    !(unclaimed&&await a.borrowableIdle(id,()=>true)))throw Error('Unconfirmed rollback');
        }
    });
    channel.confirmAudio=async current=>{
        if(!current()||!a.file||!await a.ownsPlayback()||!current())return null;
        return {id:a.connId,file:a.file};
    };
    const release=a.release.bind(a);
    a.release=async()=>{await release();await channel.reconcile().catch(()=>{});};
    return channel;
}
module.exports={install};
