import assert from 'node:assert/strict'
import { badgeSizes, calculateBadgeLayout, cmTo600Dpi, normalizeBadgeMargins, presetInnerDiameter, presetPadding } from '../src/utils/badgeLayout.js'

assert.deepEqual(badgeSizes['32mm'], { face: 3.2, cut: 4.4 })
assert.deepEqual(badgeSizes['44mm'], { face: 4.4, cut: 5.4 })
assert.deepEqual(badgeSizes['58mm'], { face: 5.8, cut: 7.0 })
assert.deepEqual(badgeSizes['75mm'], { face: 7.5, cut: 8.6 })
assert.equal(presetInnerDiameter('58mm', 0.2), 6.6)
assert.equal(presetInnerDiameter('75mm', 0.3), 8.0)
assert.equal(presetInnerDiameter('58mm', 3.5), null)
assert.equal(presetPadding('58mm', 6.4), 0.3)
assert.equal(presetPadding('58mm', 7.1), null)
assert.deepEqual(normalizeBadgeMargins({ outerMargin: 0.2 }), { outerMarginX: 0.2, outerMarginY: 0.2 })

const a4 = { width: 4961, height: 7016, diam: 7.0, padding: 0.2 }
const grid = calculateBadgeLayout({ ...a4, mode: 'grid', row: 4, col: 3 })
const staggered = calculateBadgeLayout({ ...a4, mode: 'staggered' })
assert.equal(grid, null)
assert.equal(staggered.count, 11)
assert.deepEqual(staggered.positions.map((row) => row.length), [2, 1, 2, 1, 2, 1, 2])
assert.equal(staggered.positions[1][0].x, (a4.width - cmTo600Dpi(a4.diam + a4.padding * 2)) / 2)
assert.equal(staggered.positions[1][0].y - staggered.positions[0][0].y, cmTo600Dpi(a4.diam + a4.padding * 2) / 2)

const diameter = cmTo600Dpi(a4.diam + a4.padding * 2)
for (const row of staggered.positions) for (const point of row) {
  assert.ok(point.x >= 0 && point.y >= 0)
  assert.ok(point.x + diameter <= a4.width + 0.001)
  assert.ok(point.y + diameter <= a4.height + 0.001)
}
const centers = staggered.positions.flat().map(({ x, y }) => ({ x: x + diameter / 2, y: y + diameter / 2 }))
for (let i = 0; i < centers.length; i++) for (let j = i + 1; j < centers.length; j++) {
  assert.ok(Math.hypot(centers[i].x - centers[j].x, centers[i].y - centers[j].y) >= diameter - 0.001)
}
assert.equal(calculateBadgeLayout({ ...a4, width: diameter - 1, mode: 'staggered' }), null)
assert.ok(calculateBadgeLayout({ ...a4, width: diameter + 10, mode: 'staggered' }).positions.every((row) => row.length === 1))
assert.equal(calculateBadgeLayout({ ...a4, mode: 'grid', row: 10, col: 3 }), null)

const inset = cmTo600Dpi(0.1)
const withMargin = calculateBadgeLayout({ ...a4, outerMargin: 0.1, mode: 'staggered' })
assert.equal(withMargin.count, 8)
for (const point of withMargin.positions.flat()) {
  assert.ok(point.x >= inset - 0.001 && point.y >= inset - 0.001)
  assert.ok(point.x + diameter <= a4.width - inset + 0.001)
  assert.ok(point.y + diameter <= a4.height - inset + 0.001)
}
const spacedCenters = withMargin.positions.flat().map(({ x, y }) => ({ x: x + diameter / 2, y: y + diameter / 2 }))
for (let i = 0; i < spacedCenters.length; i++) for (let j = i + 1; j < spacedCenters.length; j++) {
  assert.ok(Math.hypot(spacedCenters[i].x - spacedCenters[j].x, spacedCenters[i].y - spacedCenters[j].y) >= diameter + 2 * inset - 0.001)
}
const topLeft = withMargin.positions[0][0]
const nextLeft = withMargin.positions[2][0]
assert.ok(nextLeft.y - (topLeft.y + diameter) >= 2 * inset - 0.001)
assert.ok(topLeft.y >= inset - 0.001)
assert.ok(nextLeft.y + diameter <= a4.height - inset + 0.001)
assert.equal(calculateBadgeLayout({ ...a4, outerMargin: 0.2, mode: 'staggered' }).count, 6)
assert.equal(calculateBadgeLayout({ ...a4, outerMargin: 10, mode: 'staggered' }), null)
const gridWithMargin = calculateBadgeLayout({ ...a4, outerMargin: 0.1, mode: 'grid', row: 3, col: 2 })
assert.ok(gridWithMargin.positions.flat().every((point) => point.x >= inset && point.y >= inset))
const horizontalOnly = calculateBadgeLayout({ ...a4, outerMarginX: 0.2, outerMarginY: 0, mode: 'staggered' })
const verticalOnly = calculateBadgeLayout({ ...a4, outerMarginX: 0, outerMarginY: 0.2, mode: 'staggered' })
assert.equal(horizontalOnly.count, 8)
assert.equal(verticalOnly.count, 8)
assert.ok(horizontalOnly.positions.flat().every((point) => point.x >= cmTo600Dpi(0.2) - 0.001))
assert.ok(verticalOnly.positions.flat().every((point) => point.y >= cmTo600Dpi(0.2) - 0.001))

const wide = calculateBadgeLayout({ width: diameter * 4.8, height: diameter * 4, diam: a4.diam, padding: a4.padding, mode: 'staggered' })
assert.deepEqual(wide.positions.map((row) => row.length), [3, 2, 3, 2, 3, 2, 3])
assert.equal(wide.count, 18)
const widePoints = wide.positions.flat()
assert.equal(new Set(widePoints.map((point) => point.x.toFixed(3))).size, 5)
for (let i = 0; i < widePoints.length; i++) for (let j = i + 1; j < widePoints.length; j++) {
  assert.ok(Math.hypot(widePoints[i].x - widePoints[j].x, widePoints[i].y - widePoints[j].y) >= diameter - 0.001)
}
console.log('badge layout tests passed')
