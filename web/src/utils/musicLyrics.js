function timestampSeconds(match) {
  return Number(match[1]) * 60 + Number(match[2]) + Number(`0.${String(match[3] || '0').padEnd(3, '0')}`)
}

function cleanText(value) {
  return String(value || '')
    .replace(/<\d{1,3}:\d{2}(?:[.:]\d{1,3})?>/g, '')
    .replace(/\(\d+\s*,\s*\d+\)/g, '')
    .replace(/\s+/g, ' ')
    .trim()
}

function comparable(value) {
  return String(value || '').replace(/[\s，。！？、,.!?；;：:'"“”‘’（）()《》【】\[\]]/g, '').toLowerCase()
}

export function parseLrc(text) {
  const parsed = []
  for (const row of String(text || '').split(/\r?\n/)) {
    const matches = [...row.matchAll(/\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]/g)]
    if (!matches.length) continue
    const value = cleanText(row.replace(/\[[^\]]+\]/g, ''))
    if (!value) continue
    for (const match of matches) parsed.push({ time:timestampSeconds(match), text:value })
  }
  parsed.sort((a, b) => a.time - b.time)

  const lines = []
  for (const line of parsed) {
    const previous = lines.at(-1)
    if (!previous) { lines.push({ ...line, lastTime:line.time }); continue }
    const currentText = comparable(line.text)
    const previousText = comparable(previous.text)
    const gap = line.time - previous.lastTime
    if (!currentText) continue

    // QQ/KRC conversions may attach every word timestamp to the completed line.
    if (currentText === previousText && gap <= 2) { previous.lastTime = line.time; continue }

    // Some karaoke lyrics emit “归” → “归途” → “归途也” as separate rows.
    // Keep the first timestamp but replace its text with the completed sentence.
    if (gap <= 5 && currentText.startsWith(previousText) && currentText.length - previousText.length <= 3) {
      previous.text = line.text
      previous.lastTime = line.time
      continue
    }
    if (gap <= 5 && previousText.startsWith(currentText) && previousText.length - currentText.length <= 3) { previous.lastTime = line.time; continue }
    lines.push({ ...line, lastTime:line.time })
  }
  return lines.map(({ time, text:lineText }) => ({ time, text:lineText }))
}

export function pickLyricExcerpt(lines, count = 4, random = Math.random) {
  const metadata = /^(作词|作曲|编曲|制作人|演唱|歌手|混音|母带|录音|发行|出品|监制|OP|SP|翻译|纯音乐|请欣赏)\s*[：:]/i
  const usable = []
  for (const line of Array.isArray(lines) ? lines : []) {
    const value = String(line?.text || '').trim()
    if (value.length < 2 || value.length > 52 || metadata.test(value)) continue
    if (usable.at(-1)?.text === value) continue
    usable.push({ time:Number(line?.time || 0), text:value })
  }
  if (!usable.length) return []
  const size = Math.min(Math.max(2, Number(count) || 4), usable.length)
  const maxStart = usable.length - size
  const ratio = Math.min(.999999, Math.max(0, Number(random?.()) || 0))
  return usable.slice(Math.floor(ratio * (maxStart + 1)), Math.floor(ratio * (maxStart + 1)) + size)
}
