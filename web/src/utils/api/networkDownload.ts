import { baseUrl, getApiToken } from './requests'

async function call(path: string, method = 'GET', body?: any) {
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(getApiToken() ? { Authorization: `Bearer ${getApiToken()}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    return await response.json()
  } catch (error: any) {
    return { code: 0, message: error?.message || '本地下载服务不可用', data: null }
  }
}

export const fetchNetworkDownloadStatus = () => call('/network-download/status')
export const checkNetworkDownloadUpdate = () => call('/network-download/check-update', 'POST')
export const installNetworkDownloader = () => call('/network-download/install', 'POST')
export const analyzeNetworkUrls = (payload: any) => call('/network-download/analyze', 'POST', payload)
export const createNetworkDownloadJobs = (payload: any) => call('/network-download/jobs', 'POST', payload)
export const fetchNetworkDownloadJobs = () => call('/network-download/jobs')
export const cancelNetworkDownloadJob = (id: string) => call(`/network-download/jobs/${encodeURIComponent(id)}/cancel`, 'POST')
export const retryNetworkDownloadJob = (id: string) => call(`/network-download/jobs/${encodeURIComponent(id)}/retry`, 'POST')
