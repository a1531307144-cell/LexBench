import { describe, expect, it } from 'vitest'
import { detectPaperBox, samePaperBox, type TrimImage } from './pdfTrim'

const BLACK = 8
const PAPER = 250

interface Frame {
  l: number
  t: number
  r: number
  b: number
}

/** 生成一张「黑框 + 白纸 + 几行字」的扫描页小图；frame 各边为 0 表示该侧没有黑框 */
function scanPage(
  w: number,
  h: number,
  frame: Frame,
  opts: { ink?: number; paper?: number; noise?: number; alphaPaper?: boolean } = {}
): TrimImage {
  const ink = opts.ink ?? BLACK
  const paper = opts.paper ?? PAPER
  const noise = opts.noise ?? 0
  const data = new Uint8ClampedArray(w * h * 4)
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = (y * w + x) * 4
      const inFrame = x < frame.l || x >= w - frame.r || y < frame.t || y >= h - frame.b
      let v = inFrame ? ink : paper
      // 纸面上几行「字」：虚线条带（整行不会全黑）
      if (!inFrame && y % 12 === 6 && x % 4 !== 0) v = ink
      if (noise && inFrame && (x * 7 + y * 13) % 100 < noise) v = paper
      data[i] = v
      data[i + 1] = v
      data[i + 2] = v
      data[i + 3] = opts.alphaPaper && !inFrame ? 0 : 255
    }
  }
  return { data, width: w, height: h }
}

const near = (a: number, b: number, tol = 0.012) => Math.abs(a - b) <= tol

describe('detectPaperBox', () => {
  it('四边黑框：裁出纸张区域（含约 0.4% 的安全边）', () => {
    // 200×300，黑框 左20 上30 右10 下40
    const r = detectPaperBox(scanPage(200, 300, { l: 20, t: 30, r: 10, b: 40 }))
    expect(r).not.toBeNull()
    expect(near(r!.x, 0.095, 0.01)).toBe(true)
    expect(near(r!.y, 0.093, 0.01)).toBe(true)
    expect(near(r!.width, 0.855, 0.015)).toBe(true)
    expect(near(r!.height, 0.773, 0.015)).toBe(true)
  })

  it('没有黑边的普通页不裁', () => {
    expect(detectPaperBox(scanPage(200, 300, { l: 0, t: 0, r: 0, b: 0 }))).toBeNull()
  })

  it('只有上下有黑框时只裁上下，左右保持整页', () => {
    const r = detectPaperBox(scanPage(200, 300, { l: 0, t: 40, r: 0, b: 30 }))!
    expect(r.x).toBe(0)
    expect(r.width).toBe(1)
    expect(near(r.y, 0.13, 0.005)).toBe(true)
    expect(near(r.height, 0.773, 0.01)).toBe(true)
  })

  it('黑框太窄（不足 1.2%）视为纸张阴影，不裁', () => {
    // 200 宽：1 像素 = 0.5%
    expect(detectPaperBox(scanPage(200, 300, { l: 1, t: 1, r: 1, b: 2 }))).toBeNull()
  })

  it('整页深色（封面照片）不裁', () => {
    const data = new Uint8ClampedArray(100 * 100 * 4).fill(BLACK)
    for (let i = 3; i < data.length; i += 4) data[i] = 255
    expect(detectPaperBox({ data, width: 100, height: 100 })).toBeNull()
  })

  it('黑框内侧不是浅色纸面时不裁', () => {
    expect(detectPaperBox(scanPage(200, 300, { l: 30, t: 30, r: 30, b: 30 }, { paper: 90 }))).toBeNull()
  })

  it('裁完剩余不足 55% 时不裁（防止把整页内容切掉）', () => {
    expect(detectPaperBox(scanPage(200, 300, { l: 70, t: 70, r: 70, b: 70 }))).toBeNull()
  })

  it('条带里有扫描噪点仍能识别', () => {
    const r = detectPaperBox(scanPage(200, 300, { l: 20, t: 20, r: 20, b: 20 }, { noise: 1 }))!
    expect(near(r.x, 0.095, 0.006)).toBe(true)
    expect(near(r.width, 0.81, 0.01)).toBe(true)
  })

  it('透明区域按白纸处理（PDF 页面底色为白）', () => {
    const r = detectPaperBox(scanPage(200, 300, { l: 20, t: 20, r: 20, b: 20 }, { alphaPaper: true }))!
    expect(near(r.x, 0.095, 0.006)).toBe(true)
  })

  it('尺寸不合法或数据不足时返回 null', () => {
    expect(detectPaperBox({ data: new Uint8ClampedArray(4), width: 10, height: 10 })).toBeNull()
  })
})

describe('samePaperBox', () => {
  it('都为 null 算相同；一个为 null 算不同', () => {
    expect(samePaperBox(null, null)).toBe(true)
    expect(samePaperBox(null, { x: 0, y: 0, width: 1, height: 1 })).toBe(false)
  })

  it('差异在 0.5% 以内算同一裁法', () => {
    const a = { x: 0.1, y: 0.1, width: 0.8, height: 0.8 }
    expect(samePaperBox(a, { x: 0.104, y: 0.1, width: 0.798, height: 0.8 })).toBe(true)
    expect(samePaperBox(a, { x: 0.12, y: 0.1, width: 0.8, height: 0.8 })).toBe(false)
  })
})
