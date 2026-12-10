'use strict';
const assert=require('assert'),Player=require('../service/player').Player;
const commands=[];let owned=true,resolveOwnership;
const audio={ownsConnection:async()=>owned};
const player=new Player({audio:audio,log:()=>{}});
player.items=[{type:'track',id:'1'}];player.index=0;player.gen=5;player.state='playing';
player.next=async manual=>{assert(manual);commands.push('next');};
player.previous=async()=>commands.push('previous');
(async()=>{
 await player.wheel('next',5);await player.wheel('previous',5);
 assert.deepStrictEqual(commands,['next','previous']);
 owned=false;await player.wheel('next',5);assert.strictEqual(commands.length,2,'foreign audio source');
 owned=true;await player.wheel('next',4);assert.strictEqual(commands.length,2,'stale UI generation');
 player.state='paused';await player.wheel('next',5);assert.strictEqual(commands.length,2,'released route cannot claim radio');player.state='playing';
 audio.ownsConnection=()=>new Promise(resolve=>{resolveOwnership=resolve;});
 const pending=player.wheel('next',5);player.gen++;resolveOwnership(true);await pending;
 assert.strictEqual(commands.length,2,'replacement during async native ownership read');
 console.log('PASS: wheel commands require current playback generation and native audio ownership before skipping');
})().catch(error=>{console.error(error.stack);process.exitCode=1;});
