export const badgeSizes = {
  '32mm': { face: 3.2, cut: 4.4 },
  '44mm': { face: 4.4, cut: 5.4 },
  '58mm': { face: 5.8, cut: 7.0 },
  '75mm': { face: 7.5, cut: 8.6 },
}

export function cmTo600Dpi(cm) {
  return Number(cm) / 2.54 * 600
}

export function presetInnerDiameter(preset, padding) {
  const cut = badgeSizes[preset]?.cut
  const inset = Number(padding)
  if (!cut || !Number.isFinite(inset) || inset < 0 || inset * 2 >= cut) return null
  return Number((cut - inset * 2).toFixed(2))
}

export function presetPadding(preset, diameter) {
  const cut = badgeSizes[preset]?.cut
  const inner = Number(diameter)
  if (!cut || !Number.isFinite(inner) || inner <= 0 || inner > cut) return null
  return Number(((cut - inner) / 2).toFixed(2))
}

export function normalizeBadgeMargins(layout = {}) {
  const { outerMargin, ...rest } = layout
  return {
    ...rest,
    outerMarginX: rest.outerMarginX ?? outerMargin ?? 0,
    outerMarginY: rest.outerMarginY ?? outerMargin ?? 0,
  }
}

export function calculateBadgeLayout({ width, height, diam, padding, outerMargin, outerMarginX = outerMargin ?? 0, outerMarginY = outerMargin ?? 0, row, col, mode = 'grid' }) {
  const circleDiameter = cmTo600Dpi(Number(diam) + Number(padding) * 2)
  const marginX = cmTo600Dpi(Number(outerMarginX))
  const marginY = cmTo600Dpi(Number(outerMarginY))
  const slotWidth = circleDiameter + marginX * 2
  const slotHeight = circleDiameter + marginY * 2
  if (![width, height, circleDiameter].every((value) => Number.isFinite(value) && value > 0) || !Number.isFinite(marginX) || !Number.isFinite(marginY) || marginX < 0 || marginY < 0 || width < slotWidth || height < slotHeight) return null
  let positions = []
  if (mode === 'staggered') {
    const rows = Math.floor(height / slotHeight)
    const startY = (height - rows * slotHeight) / 2
    // 偶数列齐排，奇数列少一个并下移半个高度。
    // 相邻列至少相隔 sqrt(3)/2 个占位宽度，避免错落的圆相交。
    const minimumPitchX = slotWidth * Math.sqrt(3) / 2
    const columns = Math.floor((width - slotWidth + 0.001) / minimumPitchX) + 1
    if (rows < 2 || columns < 3) {
      return calculateBadgeLayout({ width, height, diam, padding, outerMarginX, outerMarginY, row: rows, col: Math.floor(width / slotWidth), mode: 'grid' })
    }
    const pitchX = (width - slotWidth) / (columns - 1)
    for (let r = 0; r < rows; r++) {
      positions.push(Array.from({ length: Math.ceil(columns / 2) }, (_, c) => ({
        x: marginX + c * 2 * pitchX,
        y: startY + r * slotHeight + marginY,
      })))
      if (r < rows - 1) positions.push(Array.from({ length: Math.floor(columns / 2) }, (_, c) => ({
        x: marginX + (c * 2 + 1) * pitchX,
        y: startY + (r + 0.5) * slotHeight + marginY,
      })))
    }
  } else {
    if (!Number.isInteger(row) || !Number.isInteger(col) || row < 1 || col < 1 || row * slotHeight > height || col * slotWidth > width) return null
    const gapX = (width - col * slotWidth) / (col + 1)
    const gapY = (height - row * slotHeight) / (row + 1)
    for (let r = 0; r < row; r++) positions.push(Array.from({ length: col }, (_, c) => ({
      x: marginX + gapX * (c + 1) + slotWidth * c,
      y: marginY + gapY * (r + 1) + slotHeight * r,
    })))
  }
  return { positions, count: positions.reduce((total, cells) => total + cells.length, 0) }
}
