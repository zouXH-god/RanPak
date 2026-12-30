import { baseUrl, getApiToken } from './requests'

async function call(path: string, method = 'GET', body?: unknown) {
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(getApiToken() ? { Authorization: `Bearer ${getApiToken()}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return await response.json()
  } catch (error: any) {
    return { code: 0, message: error?.message || '本地音乐服务不可用', data: null }
  }
}

export const fetchMusicDownloadStatus = () => call('/music-download/status')
export const checkMusicDownloadUpdate = () => call('/music-download/check-update', 'POST')
export const installMusicDownloader = () => call('/music-download/install', 'POST')
export const startMusicDownloader = () => call('/music-download/start', 'POST')
export const stopMusicDownloader = () => call('/music-download/stop', 'POST')
export const searchMusic = (payload: unknown) => call('/music-download/search', 'POST', payload)
export const fetchPlaylistSongs = (payload: unknown) => call('/music-download/playlist', 'POST', payload)
export const fetchAlbumSongs = (payload: unknown) => call('/music-download/album', 'POST', payload)
export const fetchRecommendedPlaylists = (payload: unknown) => call('/music-download/playlists/recommend', 'POST', payload)
export const fetchPlaylistCategories = (payload: unknown) => call('/music-download/playlists/categories', 'POST', payload)
export const fetchCategoryPlaylists = (payload: unknown) => call('/music-download/playlists/category', 'POST', payload)
export const fetchUserPlaylists = (payload: unknown) => call('/music-download/playlists/user', 'POST', payload)
export const createMusicPlayback = (item: unknown) => call('/music-download/playback', 'POST', { item })
export const fetchMusicLyric = (item: unknown) => call('/music-download/lyric', 'POST', { item })
export const revokeMusicPlayback = (ticket: string) => call(`/music-download/playback/${encodeURIComponent(ticket)}`, 'DELETE')
export const fetchMusicLoginSources = () => call('/music-download/login/sources')
export const createMusicLogin = (source: string) => call(`/music-download/login/${encodeURIComponent(source)}`, 'POST')
export const fetchMusicLoginStatus = (source: string, key: string) => call(`/music-download/login/${encodeURIComponent(source)}/status?key=${encodeURIComponent(key)}`)
export const startQQBrowserLogin = () => call('/music-download/login/qq-browser/start', 'POST')
export const fetchQQBrowserLoginStatus = () => call('/music-download/login/qq-browser/status')
export const fetchMusicCookieStatus = () => call('/music-download/cookies/status')
export const fetchMusicCookieDiagnostics = () => call('/music-download/cookies/diagnostics')
export const validateQQMusicCredentials = () => call('/music-download/cookies/qq/validate', 'POST')
export const fetchQQLocalCookieSyncStatus = () => call('/music-download/cookies/qq/local-sync')
export const syncQQLocalMusicCookie = () => call('/music-download/cookies/qq/local-sync', 'POST')
export const setMusicCookie = (source: string, cookie: string) => call(`/music-download/cookies/${encodeURIComponent(source)}`, 'PUT', { cookie })
export const deleteMusicCookie = (source: string) => call(`/music-download/cookies/${encodeURIComponent(source)}`, 'DELETE')
export const createMusicDownloadJobs = (payload: unknown) => call('/music-download/jobs', 'POST', payload)
export const fetchMusicDownloadJobs = () => call('/music-download/jobs')
export const cancelMusicDownloadJob = (id: string) => call(`/music-download/jobs/${encodeURIComponent(id)}/cancel`, 'POST')
export const retryMusicDownloadJob = (id: string) => call(`/music-download/jobs/${encodeURIComponent(id)}/retry`, 'POST')
export const deleteMusicDownloadJob = (id: string) => call(`/music-download/jobs/${encodeURIComponent(id)}`, 'DELETE')
export const clearFinishedMusicDownloadJobs = () => call('/music-download/jobs', 'DELETE')
