<template>
  <div class="player-bar">
    <audio ref="audio" preload="metadata" @timeupdate="syncTime" @loadedmetadata="syncDuration" @play="setPlaying(true)" @pause="setPlaying(false)" @ended="next(true)" @error="audioError" />
    <div class="identity">
      <div class="cover" :class="{ playing }"><img v-if="current?.cover" :src="current.cover" alt="" /><el-icon v-else><Headset /></el-icon></div>
      <div class="copy"><strong>{{ current?.name || '尚未选择歌曲' }}</strong><span>{{ current?.artist || '从发现或搜索结果开始播放' }}</span></div>
      <button class="tool" :disabled="!current" :class="{ liked:isFavorite(current) }" title="收藏" @click="emit('toggle-favorite', current)"><el-icon><StarFilled v-if="isFavorite(current)" /><Star v-else /></el-icon></button>
    </div>
    <div class="center">
      <div class="controls">
        <button class="tool" :class="{ active:shuffle }" title="随机播放" @click="shuffle=!shuffle"><el-icon><Switch /></el-icon></button>
        <button class="tool" :disabled="!queue.length" title="上一首" @click="previous"><el-icon><DArrowLeft /></el-icon></button>
        <button class="play" :disabled="!current || loading" @click="togglePlay"><span v-if="loading" class="spinner"></span><el-icon v-else><VideoPause v-if="playing" /><VideoPlay v-else /></el-icon></button>
        <button class="tool" :disabled="!queue.length" title="下一首" @click="next(false)"><el-icon><DArrowRight /></el-icon></button>
        <button class="tool" :class="{ active:repeatOne }" title="单曲循环" @click="repeatOne=!repeatOne"><el-icon><RefreshRight /></el-icon></button>
      </div>
      <div class="progress"><span>{{ timeText(currentTime) }}</span><el-slider v-model="currentTime" :max="sliderMax" :show-tooltip="false" @input="beginSeek" @change="commitSeek" /><span>{{ timeText(duration) }}</span></div>
      <small v-if="error" class="error">{{ error }}</small>
    </div>
    <div class="tools">
      <button class="tool" title="歌词" @click="emit('panel-request','lyrics')"><span class="word">词</span></button>
      <el-icon><Microphone /></el-icon><el-slider v-model="volume" class="volume" :max="1" :step=".05" :show-tooltip="false" @input="applyVolume" />
      <button class="tool badge" title="播放队列" @click="emit('panel-request','queue')"><el-icon><Tickets /></el-icon><i>{{ queue.length }}</i></button>
    </div>
  </div>
</template>
<script setup>
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { DArrowLeft,DArrowRight,Headset,Microphone,RefreshRight,Star,StarFilled,Switch,Tickets,VideoPause,VideoPlay } from '@element-plus/icons-vue'
import { baseUrl } from '../utils/api/requests'
import { persistentStorage } from '../utils/sqliteStorage'
import { createMusicPlayback,revokeMusicPlayback } from '../utils/api/musicDownload'
const props=defineProps({ favoriteKeys:{type:Array,default:()=>[]} })
const emit=defineEmits(['state-change','toggle-favorite','panel-request','played'])
const QUEUE_KEY='ran-pak.music.queue',VOLUME_KEY='ran-pak.music.volume'
function readQueue(){try{const value=JSON.parse(persistentStorage.getItem(QUEUE_KEY)||'[]');return Array.isArray(value)?value.slice(0,200):[]}catch{return[]}}
const audio=ref(null),queue=ref(readQueue()),currentIndex=ref(queue.value.length?0:-1),playing=ref(false),loading=ref(false),error=ref('')
const currentTime=ref(0),duration=ref(0),volume=ref(Number(persistentStorage.getItem(VOLUME_KEY)||.8)),shuffle=ref(false),repeatOne=ref(false),seeking=ref(false)
let ticket=''
const current=computed(()=>queue.value[currentIndex.value]||null)
const sliderMax=computed(()=>Number.isFinite(duration.value)&&duration.value>0?duration.value:1)
const mediaSessionSupported=typeof navigator!=='undefined'&&'mediaSession' in navigator
const songKey=song=>song?`${song.source||''}:${song.id||song.name||''}`:''
const isFavorite=song=>props.favoriteKeys.includes(songKey(song))
const snapshot=()=>({current:current.value,queue:[...queue.value],currentIndex:currentIndex.value,playing:playing.value,currentTime:currentTime.value,duration:duration.value,volume:volume.value,shuffle:shuffle.value,repeatOne:repeatOne.value})
function emitState(){emit('state-change',snapshot())}
watch([current,queue,playing,currentTime,duration,volume,shuffle,repeatOne],emitState,{deep:true,immediate:true})
watch(queue,value=>persistentStorage.setItem(QUEUE_KEY,JSON.stringify(value)),{deep:true})
watch(volume,value=>persistentStorage.setItem(VOLUME_KEY,String(value)))
watch(current,updateSystemMediaMetadata,{immediate:true})
watch(playing,updateSystemPlaybackState,{immediate:true})
async function add(song,playNow=false){if(!song)return;const key=songKey(song),existing=queue.value.findIndex(item=>songKey(item)===key);const index=existing>=0?existing:queue.value.push({...song})-1;if(existing>=0)ElMessage.info('歌曲已在播放队列中');else ElMessage.success('已加入播放队列');if(playNow||currentIndex.value<0)await playIndex(index);else emitState();return index}
async function addMany(songs,playNow=false){if(!songs?.length)return;const start=queue.value.length;let added=0;for(const song of songs)if(!queue.value.some(item=>songKey(item)===songKey(song))){queue.value.push({...song});added++}if(added)ElMessage.success(`已加入 ${added} 首歌曲`);else ElMessage.info('所选歌曲已在队列中');if((playNow||currentIndex.value<0)&&queue.value.length)await playIndex(start<queue.value.length?start:0);else emitState()}
async function playIndex(index){if(index<0||index>=queue.value.length||loading.value)return;loading.value=true;error.value='';if(ticket)await revokeMusicPlayback(ticket);const res=await createMusicPlayback(queue.value[index]);if(!res?.data){loading.value=false;error.value=res?.message||'创建播放链接失败';emitState();return}ticket=res.data.ticket;currentIndex.value=index;currentTime.value=0;duration.value=Number(current.value?.duration||0);audio.value.src=`${baseUrl}${res.data.streamPath}`;audio.value.load();applyVolume();try{await audio.value.play();emit('played',current.value)}catch(reason){error.value=reason?.message||'播放失败，请重试'}finally{loading.value=false;emitState()}}
async function togglePlay(){if(!audio.value||!current.value)return;if(audio.value.paused){if(!audio.value.src)return playIndex(currentIndex.value);try{await audio.value.play()}catch(reason){error.value=reason?.message||'播放失败'}}else audio.value.pause()}
function previous(){if(queue.value.length)playIndex((currentIndex.value-1+queue.value.length)%queue.value.length)}
function next(ended=false){if(!queue.value.length)return;if(ended&&repeatOne.value)return playIndex(currentIndex.value);const index=shuffle.value?Math.floor(Math.random()*queue.value.length):(currentIndex.value+1)%queue.value.length;playIndex(index)}
function remove(index){if(index<0||index>=queue.value.length)return;const active=index===currentIndex.value;queue.value.splice(index,1);if(!queue.value.length)return clear();if(index<currentIndex.value)currentIndex.value--;else if(active)playIndex(Math.min(index,queue.value.length-1));emitState()}
function clear(){audio.value?.pause();audio.value?.removeAttribute('src');if(ticket)revokeMusicPlayback(ticket);ticket='';queue.value=[];currentIndex.value=-1;currentTime.value=0;duration.value=0;playing.value=false;emitState()}
function setPlaying(value){playing.value=value;updateSystemPlaybackState();emitState()}function syncTime(){if(!seeking.value)currentTime.value=Number(audio.value?.currentTime||0);updateSystemPosition()}function syncDuration(){const value=audio.value?.duration;duration.value=Number.isFinite(value)&&value>0?value:Number(current.value?.duration||0);updateSystemPosition()}function beginSeek(){seeking.value=true}function commitSeek(value){if(audio.value&&Number.isFinite(value))audio.value.currentTime=value;seeking.value=false;syncTime()}function applyVolume(){if(audio.value)audio.value.volume=Math.max(0,Math.min(1,volume.value))}function audioError(){if(audio.value?.error)error.value='音频加载失败，可能需要登录或该音源暂不可用'}function timeText(value){const n=Math.max(0,Number(value)||0);return`${Math.floor(n/60)}:${String(Math.floor(n%60)).padStart(2,'0')}`}
function updateSystemMediaMetadata(song){if(!mediaSessionSupported)return;try{navigator.mediaSession.metadata=song?new MediaMetadata({title:song.name||'未命名歌曲',artist:song.artist||'未知歌手',album:song.album||'',artwork:song.cover?[{src:song.cover}]:[]}):null}catch{}updateSystemPlaybackState();updateSystemPosition()}
function updateSystemPlaybackState(){if(!mediaSessionSupported)return;try{navigator.mediaSession.playbackState=current.value?(playing.value?'playing':'paused'):'none'}catch{}}
function updateSystemPosition(){if(!mediaSessionSupported||!current.value)return;const total=Number(audio.value?.duration||duration.value||0),position=Number(audio.value?.currentTime||currentTime.value||0);if(!Number.isFinite(total)||total<=0||!Number.isFinite(position))return;try{navigator.mediaSession.setPositionState({duration:total,playbackRate:Number(audio.value?.playbackRate||1),position:Math.max(0,Math.min(position,Math.max(0,total-.001)))})}catch{}}
function systemSeek(offset){if(!audio.value||!Number.isFinite(audio.value.duration)||audio.value.duration<=0)return;audio.value.currentTime=Math.max(0,Math.min(audio.value.duration,Number(audio.value.currentTime||0)+offset));syncTime()}
function setupSystemMediaControls(){if(!mediaSessionSupported)return;const handlers={play:()=>{if(audio.value?.paused)togglePlay()},pause:()=>{if(audio.value&&!audio.value.paused)audio.value.pause()},previoustrack:previous,nexttrack:()=>next(false),seekbackward:event=>systemSeek(-Number(event?.seekOffset||10)),seekforward:event=>systemSeek(Number(event?.seekOffset||10)),seekto:event=>{const target=Number(event?.seekTime);if(!audio.value||!Number.isFinite(target))return;if(event?.fastSeek&&typeof audio.value.fastSeek==='function')audio.value.fastSeek(target);else audio.value.currentTime=target;syncTime()},stop:()=>{if(!audio.value)return;audio.value.pause();audio.value.currentTime=0;syncTime()}};for(const[action,handler]of Object.entries(handlers)){try{navigator.mediaSession.setActionHandler(action,handler)}catch{}}}
function clearSystemMediaControls(){if(!mediaSessionSupported)return;for(const action of ['play','pause','previoustrack','nexttrack','seekbackward','seekforward','seekto','stop']){try{navigator.mediaSession.setActionHandler(action,null)}catch{}}try{navigator.mediaSession.metadata=null;navigator.mediaSession.playbackState='none'}catch{}}
setupSystemMediaControls()
onBeforeUnmount(()=>{audio.value?.pause();if(ticket)revokeMusicPlayback(ticket);clearSystemMediaControls()})
defineExpose({add,addMany,playIndex,remove,clear,togglePlay,previous,next})
</script>
<style scoped>
.player-bar{height:86px;display:grid;grid-template-columns:minmax(230px,1fr) minmax(380px,1.7fr) minmax(210px,1fr);align-items:center;gap:22px;padding:10px 24px;border:1px solid rgba(255,255,255,.85);border-radius:22px 22px 0 0;background:rgba(250,250,255,.92);box-shadow:0 -12px 42px rgba(51,42,117,.14);backdrop-filter:blur(26px);color:#29253d}.identity,.controls,.progress,.tools{display:flex;align-items:center}.identity{min-width:0;gap:11px}.cover{display:grid;width:58px;height:58px;flex:0 0 auto;place-items:center;overflow:hidden;border-radius:16px;background:#705cdb;color:white;font-size:23px;box-shadow:0 7px 20px rgba(90,83,206,.25)}.cover img{width:100%;height:100%;object-fit:cover}.cover.playing img{animation:pulse 4s ease-in-out infinite}.copy{display:flex;min-width:0;flex:1;flex-direction:column}.copy>*{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.copy strong{font-size:13px}.copy span{margin-top:4px;color:#908a9e;font-size:11px}.center{position:relative;min-width:0}.controls{justify-content:center;gap:10px}.tool{display:grid;width:34px;height:34px;flex:0 0 auto;place-items:center;border:0;border-radius:50%;background:transparent;color:#777188;cursor:pointer;transition:.2s}.tool:hover,.tool.active{background:#eeebff;color:#6752d8}.tool:disabled{opacity:.35;cursor:not-allowed}.tool.liked{color:#ed6c9a}.play{display:grid;width:44px;height:44px;place-items:center;border:0;border-radius:50%;background:#6f5bd8;box-shadow:0 7px 21px rgba(101,83,222,.38);color:#fff;cursor:pointer;font-size:20px}.play:disabled{opacity:.5}.progress{gap:9px;color:#aaa5b6;font-size:11px}.progress span{width:32px}.progress :deep(.el-slider){flex:1}.progress :deep(.el-slider__runway),.volume :deep(.el-slider__runway){height:3px;background:#e3dfed}.progress :deep(.el-slider__bar),.volume :deep(.el-slider__bar){height:3px;background:#725be1}.progress :deep(.el-slider__button){width:10px;height:10px;border:2px solid #7560e7}.error{position:absolute;left:50%;bottom:-8px;transform:translateX(-50%);color:#de5876;white-space:nowrap}.tools{justify-content:flex-end;gap:6px;color:#817b90}.volume{width:72px}.word{font-size:11px;font-weight:700}.badge{position:relative}.badge i{position:absolute;right:-2px;top:-1px;min-width:14px;height:14px;border-radius:8px;background:#765ee8;color:#fff;font-size:11px;font-style:normal;line-height:14px}.spinner{width:16px;height:16px;border:2px solid #ffffff66;border-top-color:#fff;border-radius:50%;animation:spin .8s linear infinite}@keyframes spin{to{transform:rotate(360deg)}}@keyframes pulse{50%{transform:scale(1.06)}}@media(max-width:900px){.player-bar{grid-template-columns:210px 1fr}.tools{display:none}}@media(max-width:650px){.player-bar{height:80px;grid-template-columns:1fr;padding:8px 14px}.identity{display:none}}
</style>
