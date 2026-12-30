import assert from 'node:assert/strict'
import { parseLrc, pickLyricExcerpt } from '../src/utils/musicLyrics.js'

const duplicated = parseLrc('[00:01.00][00:02.00][00:03.00]归途也还可爱\n[00:07.00]等待少了姿态\n[00:08.00]等待少了姿态')
assert.deepEqual(duplicated.map(line => line.text), ['归途也还可爱', '等待少了姿态'])
assert.equal(duplicated[0].time, 1)

const progressive = parseLrc('[00:01.00]归\n[00:01.20]归途\n[00:01.40]归途也\n[00:01.60]归途也还\n[00:01.80]归途也还可爱')
assert.deepEqual(progressive, [{ time:1, text:'归途也还可爱' }])

const chorus = parseLrc('[00:01.00]同一句\n[00:04.00]下一句\n[00:20.00]同一句')
assert.equal(chorus.length, 3)

const enhanced = parseLrc('[00:01.00]<00:01.00>归(1000,200)<00:01.20>途(1200,200)')
assert.equal(enhanced[0].text, '归途')

const excerpt = pickLyricExcerpt([
  { time:0, text:'作词：某某' },
  { time:1, text:'第一句歌词' },
  { time:2, text:'第二句歌词' },
  { time:3, text:'第三句歌词' },
  { time:4, text:'第四句歌词' },
], 3, () => .99)
assert.deepEqual(excerpt.map(line => line.text), ['第二句歌词', '第三句歌词', '第四句歌词'])

console.log('music lyric tests passed')
