// Electron's bridge/IPC cannot clone Vue Proxy objects, including nested arrays.
// These form APIs accept JSON data; serialize in the renderer before crossing
// contextBridge. A shallow spread or toRaw() alone leaves nested proxies intact.
export function toIpcPayload(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}
