const fs = require('fs');
const path = require('path');
const { CodexError } = require('./runtime');
const MAX_IMAGE = 20 * 1024 * 1024;
const CHUNK = 192 * 1024;

function userInput(params) {
  const requestText = String(params.text || '').trim();
  const text = requestText;
  const images = params.images ?? [];
  if (!Array.isArray(images) || images.length > 4 || Buffer.byteLength(requestText) > 128 * 1024) throw new CodexError('INVALID_ARGUMENT', '最多添加 4 张图片，文字不能超过 128 KiB');
  let total = 0;
  const input = text ? [{ type: 'text', text, text_elements: [] }] : [];
  for (const url of images) {
    if (typeof url !== 'string' || !/^data:image\/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(url)) throw new CodexError('INVALID_ARGUMENT', '图片格式无效，请重新选择');
    const bytes = Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'); total += bytes.length;
    if (!imageMime(bytes) || total > 512 * 1024) throw new CodexError('INVALID_ARGUMENT', '图片过大，请压缩后重新发送');
    input.push({ type: 'image', url, detail: 'auto' });
  }
  if (!input.length) throw new CodexError('INVALID_ARGUMENT', '请填写消息或添加图片');
  return input;
}

function imageMime(bytes) {
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (/^GIF8[79]a/.test(bytes.subarray(0, 6).toString())) return 'image/gif';
  if (bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp';
  return null;
}

function imageSources(item) {
  const sources = [];
  const add = (source, label = '图片') => { if (typeof source === 'string' && source && sources.length < 16 && !sources.some(row => row.source === source)) sources.push({ source, label }); };
  const walk = (node, depth = 0, index = 0) => {
    if (!node || depth > 12 || sources.length >= 16) return;
    if (Array.isArray(node)) { node.forEach((value, i) => walk(value, depth + 1, i)); return; }
    if (typeof node === 'string') {
      for (const match of node.matchAll(/!\[([^\]]*)\]\(<?([^\n]+?)>?\)/g)) add(match[2].replace(/\s+"[^"]*"$/, ''), match[1] || '图片');
      return;
    }
    if (typeof node !== 'object') return;
    if (['encrypted_content', 'encryptedContent', 'input_audio', 'inputAudio'].includes(node.type)) return;
    if ((node.fileId || node.file_id) && !node.savedPath && !node.result && !node.url && !node.path &&
        ['imageGeneration', 'image', 'input_image', 'inputImage'].includes(node.type) && sources.length < 16) {
      sources.push({ source: '', fileIndex: node.type === 'imageGeneration' ? 0 : index, label: '图片附件' });
      return;
    }
    if (node.type === 'imageView') add(node.path, path.basename(node.path || '') || '查看的图片');
    else if (node.type === 'imageGeneration') {
      if (node.savedPath) add(node.savedPath, '生成的图片');
      else if (node.result) add(/^(data:|https?:|[A-Za-z]:[\\/]|\/)/.test(node.result) ? node.result : `data:image/png;base64,${node.result}`, '生成的图片');
    } else if (['image', 'input_image', 'localImage', 'image_url', 'inputImage'].includes(node.type)) {
      add(node.path || node.url || node.imageUrl || (typeof node.image_url === 'object' ? node.image_url.url : node.image_url) ||
        (node.data ? `data:${node.mimeType || node.mime_type || 'image/png'};base64,${node.data}` : ''), '图片');
    }
    for (const [key, value] of Object.entries(node)) {
      if (!['data', 'url', 'image_url', 'savedPath', 'path', 'encrypted_content', 'encryptedContent'].includes(key) && !(node.type === 'imageGeneration' && key === 'result')) walk(value, depth + 1);
    }
  };
  walk(item); return sources;
}

// Keep image bytes out of history/event envelopes; images are fetched on demand.
function stripImageBytes(item) {
  return JSON.parse(JSON.stringify(item, (key, value) => {
    if (key === 'encrypted_content' || key === 'encryptedContent') return undefined;
    if (['encrypted_content', 'encryptedContent', 'input_audio', 'inputAudio'].includes(value?.type) && value !== item) return { type: value.type };
    if (typeof value === 'string') {
      if (/^data:image\//.test(value) || (['data', 'result'].includes(key) && /^[A-Za-z0-9+/=\r\n]+$/.test(value) && imageMime(Buffer.from(value, 'base64')))) return '';
      return value.replace(/data:image\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/g, '');
    }
    return value;
  }));
}

async function imageChunk(source, offset) {
  if (!Number.isInteger(offset) || offset < 0 || offset > MAX_IMAGE) throw new CodexError('INVALID_ARGUMENT', '图片读取位置无效');
  let bytes;
  if (source.startsWith('data:image/')) bytes = Buffer.from(source.slice(source.indexOf(',') + 1), 'base64');
  else if (/^https?:\/\//i.test(source)) {
    const response = await fetch(source, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new CodexError('IMAGE_UNAVAILABLE', '图片链接已失效');
    const chunks = []; let size = 0;
    for await (const chunk of response.body) { size += chunk.length; if (size > MAX_IMAGE) throw new CodexError('IMAGE_TOO_LARGE', '图片超过 20 MiB'); chunks.push(chunk); }
    bytes = Buffer.concat(chunks);
  } else {
    const filename = source.startsWith('file:') ? require('url').fileURLToPath(source) : source;
    const handle = await fs.promises.open(filename, 'r').catch(() => { throw new CodexError('IMAGE_UNAVAILABLE', '电脑上的图片已移动或删除'); });
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > MAX_IMAGE) throw new CodexError('IMAGE_TOO_LARGE', '图片不可用或超过 20 MiB');
      const header = Buffer.alloc(16); await handle.read(header, 0, 16, 0);
      const mimeType = imageMime(header);
      if (!mimeType) throw new CodexError('IMAGE_UNAVAILABLE', '该输出不是受支持的图片');
      const chunk = Buffer.alloc(Math.min(CHUNK, Math.max(0, stat.size - offset)));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      return { data: chunk.subarray(0, bytesRead).toString('base64'), mimeType, total: stat.size, nextOffset: offset + bytesRead < stat.size ? offset + bytesRead : null };
    } finally { await handle.close(); }
  }
  const mimeType = imageMime(bytes);
  if (!mimeType || bytes.length > MAX_IMAGE) throw new CodexError('IMAGE_UNAVAILABLE', '图片不可用或超过 20 MiB');
  const end = Math.min(offset + CHUNK, bytes.length);
  return { data: bytes.subarray(offset, end).toString('base64'), mimeType, total: bytes.length, nextOffset: end < bytes.length ? end : null };
}
module.exports = { userInput, imageSources, stripImageBytes, imageChunk };
