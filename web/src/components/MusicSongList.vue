<template>
  <div class="song-table">
    <div class="song-header" :class="{ selectable }">
      <span v-if="selectable"></span><span>歌曲</span><span>专辑</span><span>权益</span><span>下载</span><span>{{ downloadMode ? '进度 / 时长' : '时长' }}</span><span>操作</span>
    </div>
    <article v-for="song in songs" :key="rowKey(song)" :class="{ selected:isSelected(song) }" @contextmenu.prevent="$emit('contextmenu',$event,song)">
      <label v-if="selectable" class="check"><input type="checkbox" :checked="isSelected(song)" @change="$emit('select',song)" /></label>
      <div class="track-main"><div class="cover"><img :src="song.cover||fallback" alt="" @error="imageFallback" /><button title="立即播放" @click="$emit('play',song)"><el-icon><VideoPlay /></el-icon></button></div><div class="copy"><strong :title="song.name">{{ song.name }}</strong><span :title="song.artist||'未知歌手'">{{ song.artist||'未知歌手' }}</span></div></div>
      <span class="album" :title="song.album||sourceName(song.source)">{{ song.album||sourceName(song.source) }}</span>
      <span class="badge" :class="vipClass(song)">{{ vipText(song) }}</span>
      <span class="badge download" :class="downloadState(song)">{{ downloadText(song) }}</span>
      <div class="time-cell"><template v-if="activeJob(song)"><div class="mini-progress"><i :style="{width:`${Math.round(activeJob(song).progress||0)}%`}"></i></div><small>{{ Math.round(activeJob(song).progress||0) }}%<template v-if="activeJob(song).speed"> · {{ bytes(activeJob(song).speed) }}/s</template></small></template><span v-else>{{ durationText(song.duration) }}</span></div>
      <div class="row-actions"><button :class="{ liked:isFavorite(song) }" :title="isFavorite(song)?'取消收藏':'收藏'" @click="$emit('favorite',song)"><el-icon><StarFilled v-if="isFavorite(song)" /><Star v-else /></el-icon></button><button title="添加到播放列表" @click="$emit('queue',song)"><el-icon><Plus /></el-icon></button><template v-if="downloadMode&&song.__job"><button v-if="['queued','running','processing'].includes(song.__job.status)" class="task-action" @click="$emit('jobaction','cancel',song.__job)">取消</button><button v-if="['failed','canceled','interrupted'].includes(song.__job.status)" class="task-action" @click="$emit('jobaction','retry',song.__job)">重试</button><button v-if="song.__job.outputPath" class="task-action" @click="$emit('jobaction','folder',song.__job)">目录</button><button v-if="!['queued','running','processing'].includes(song.__job.status)" class="task-action danger" @click="$emit('jobaction','remove',song.__job)">移除</button></template></div>
    </article>
  </div>
</template>

<script setup>
import { Plus,Star,StarFilled,VideoPlay } from '@element-plus/icons-vue'
const props=defineProps({songs:{type:Array,default:()=>[]},selectedKeys:{type:Array,default:()=>[]},favoriteKeys:{type:Array,default:()=>[]},jobs:{type:Array,default:()=>[]},selectable:Boolean,downloadMode:Boolean,sourceName:{type:Function,required:true}})
defineEmits(['play','queue','favorite','select','contextmenu','jobaction'])
const fallback=new URL('/app-icon.png',window.location.origin).href
const key=song=>`${song?.source||''}:${song?.id||song?.name||''}`
const rowKey=song=>song?.__job?.id||key(song)
const isSelected=song=>props.selectedKeys.includes(key(song))
const isFavorite=song=>props.favoriteKeys.includes(key(song))
const jobFor=song=>song?.__job||props.jobs.find(job=>key(job.item)===key(song)&&job.status==='success'&&job.outputPath)||props.jobs.find(job=>key(job.item)===key(song)&&['queued','running','processing'].includes(job.status))
const activeJob=song=>{const job=jobFor(song);return job&&['queued','running','processing'].includes(job.status)?job:null}
const downloaded=song=>{const job=jobFor(song);return Boolean(job?.status==='success'&&job.outputPath)}
const downloadState=song=>{const job=song?.__job||jobFor(song);return downloaded(song)?'done':activeJob(song)?'active':job?.status==='failed'?'failed':['canceled','interrupted'].includes(job?.status)?'canceled':'none'}
const downloadText=song=>{const job=song?.__job||jobFor(song);return downloaded(song)?'已下载':activeJob(song)?'下载中':job?.status==='failed'?'下载失败':['canceled','interrupted'].includes(job?.status)?'已取消':'未下载'}
function vipState(song){if(song?.isVip===true)return'vip';if(song?.isVip===false)return'free';const extra=song?.extra||{};const raw=extra.is_vip??extra.isVip??extra.vip??extra.pay_play;if(raw===undefined||raw===null||String(raw).trim()==='')return'unknown';return['0','false','free','none','null','undefined'].includes(String(raw).trim().toLowerCase())?'free':'vip'}
const vipText=song=>vipState(song)==='vip'?'VIP':vipState(song)==='free'?'免费':'待确认'
const vipClass=song=>({vip:vipState(song)==='vip',unknown:vipState(song)==='unknown'})
function durationText(value){const n=Number(value||0);return n?`${Math.floor(n/60)}:${String(Math.floor(n%60)).padStart(2,'0')}`:'--:--'}
function bytes(value){const n=Number(value||0);if(!n)return'0 B';const units=['B','KB','MB','GB'],index=Math.min(3,Math.floor(Math.log(n)/Math.log(1024)));return`${(n/1024**index).toFixed(index?1:0)} ${units[index]}`}
function imageFallback(event){const image=event.currentTarget;if(!image||image.dataset.fallbackApplied)return;image.dataset.fallbackApplied='1';image.src=fallback}
</script>

<style scoped>
.song-table{overflow:hidden;border:1px solid #fff;border-radius:16px;background:#ffffffa0}.song-header,.song-table article{display:grid;grid-template-columns:minmax(210px,1.5fr) minmax(100px,.85fr) 48px 62px 110px minmax(72px,auto);align-items:center;gap:10px}.song-header.selectable,.song-table article:has(>.check){grid-template-columns:25px minmax(210px,1.5fr) minmax(100px,.85fr) 48px 62px 110px minmax(72px,auto)}.song-header{padding:8px 13px;border-bottom:1px solid #e3deec;color:#aaa3b2;font-size:11px}.song-table article{min-height:61px;padding:7px 13px;border-bottom:1px solid #e8e3ef;transition:.16s}.song-table article:last-child{border:0}.song-table article:hover{background:#f8f5ff}.song-table article.selected{background:#f0ecff}.track-main{display:flex;min-width:0;align-items:center;gap:10px}.cover{position:relative;width:46px;height:46px;flex:0 0 auto;overflow:hidden;border-radius:11px;background:#e4dfec}.cover img{width:100%;height:100%;object-fit:cover}.cover button{position:absolute;inset:0;display:grid;place-items:center;border:0;background:#2b245a88;color:#fff;cursor:pointer;opacity:0}.song-table article:hover .cover button{opacity:1}.copy{display:flex;min-width:0;flex-direction:column}.copy strong,.copy span,.album{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.copy strong{font-size:12px}.copy span,.album{color:#918b9d;font-size:11px}.badge{justify-self:start;padding:4px 7px;border-radius:7px;background:#eef2f7;color:#8b8492;font-size:11px}.badge.vip{background:#fff0d8;color:#c47b20}.badge.unknown{background:#f3eff8;color:#978da2}.badge.download.done{background:#e3f6ed;color:#3e9972}.badge.download.active{background:#e5f3ff;color:#3985b5}.badge.download.failed{background:#ffe7ec;color:#c94d68}.badge.download.canceled{background:#f1edf4;color:#8c8494}.time-cell{display:flex;min-width:0;align-items:center;gap:6px;color:#918b9d;font-size:11px}.mini-progress{width:40px;height:4px;flex:0 0 auto;overflow:hidden;border-radius:4px;background:#e1dceb}.mini-progress i{display:block;height:100%;background:#725be1}.time-cell small{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px}.row-actions{display:flex;justify-content:flex-end;gap:3px}.row-actions button{display:grid;width:30px;height:30px;place-items:center;border:0;border-radius:50%;background:transparent;color:#9992a3;cursor:pointer}.row-actions button:hover{background:#eee9fa;color:#6b56d8}.row-actions button.liked{color:#ed6c98}.row-actions button.task-action{width:auto;padding:0 5px;border-radius:7px;color:#6b56d8;font-size:11px}.row-actions button.task-action.danger{color:#cf5870}.check input{accent-color:#725bdf}
@media(max-width:760px){.song-header{display:none}.song-table article,.song-table article:has(>.check){grid-template-columns:auto minmax(0,1fr) 56px 64px}.song-table article>.check{grid-column:1}.track-main{grid-column:2}.album,.badge.vip{display:none}.badge.download{grid-column:3}.time-cell{grid-column:4}.row-actions{grid-column:2/5}.song-table article:not(:has(>.check)) .track-main{grid-column:1/3}.song-table article:not(:has(>.check)) .badge.download{grid-column:3}.song-table article:not(:has(>.check)) .time-cell{grid-column:4}.song-table article:not(:has(>.check)) .row-actions{grid-column:1/5}}
</style>
