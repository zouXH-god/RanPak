import { ref } from 'vue'

export const musicPlayer = ref(null)
export const musicPlayerState = ref({ current:null, queue:[], currentIndex:-1, playing:false, currentTime:0, duration:0, volume:.8, shuffle:false, repeatOne:false })
export const musicPlayerFavoriteKeys = ref([])

let owner = null
let callbacks = {}

export function bindMusicPlayerPage(bindingOwner, handlers = {}) {
  owner = bindingOwner
  callbacks = handlers
}

export function unbindMusicPlayerPage(bindingOwner) {
  if (owner !== bindingOwner) return
  owner = null
  callbacks = {}
}

export function handleMusicPlayerState(value) {
  musicPlayerState.value = value
  callbacks.stateChange?.(value)
}

export function handleMusicPlayerFavorite(song) {
  callbacks.toggleFavorite?.(song)
}

export function handleMusicPlayerPanel(tab) {
  callbacks.panelRequest?.(tab)
}

export function handleMusicPlayerPlayed(song) {
  callbacks.played?.(song)
}
