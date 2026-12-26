// 扫描页「裁边」：从一张低分辨率位图里找出纸张区域，检测四周的纯黑条带（纯函数，不碰 DOM）。
//
// 背景：书刊扫描仪常把纸张以外的黑色背景一起扫进页面，每页白纸外面套一圈黑框。
// 这里只识别「整行/整列几乎全黑」的直条带，并要求内侧是浅色纸面——
// 深色封面、照片、阴影渐变都不满足条件，会被判为「不裁」，宁可少裁也不误裁。

/** 供检测用的小位图（RGBA，与 canvas getImageData 同构） */
export interface TrimImage {
  data: ArrayLike<number>
  width: number
  height: number
}

/** 纸张区域，占整页的比例（0–1），原点在左上 */
export interface PaperBox {
  x: number
  y: number
  width: number
  height: number
}

export interface TrimOptions {
  /** 亮度低于此值算「黑」（0–255） */
  darkLuma?: number
  /** 一行/一列里黑像素占比达到此值才算「纯黑条带」（容忍扫描噪点） */
  bandRatio?: number
  /** 某一侧至少裁掉这个比例才启用裁边（太窄的边通常是纸张阴影，裁了反而切字） */
  minTrim?: number
  /** 裁完后每一边至少保留的比例 */
  minKeep?: number
  /** 纸张区域平均亮度至少要有这么高（保证裁出来的确实是浅色纸面） */
  paperLuma?: number
}

const DEFAULTS: Required<TrimOptions> = {
  darkLuma: 56,
  bandRatio: 0.985,
  minTrim: 0.012,
  minKeep: 0.55,
  paperLuma: 140
}

/**
 * 检测纸张区域；没有可裁的黑边时返回 null（整页显示）。
 * 返回值已向外留了约 0.4% 的安全边，不会贴着纸边切。
 */
export function detectPaperBox(img: TrimImage, opts: TrimOptions = {}): PaperBox | null {
  const o = { ...DEFAULTS, ...opts }
  const w = Math.max(1, Math.floor(img.width))
  const h = Math.max(1, Math.floor(img.height))
  const n = w * h
  if (img.data.length < n * 4) return null

  // 逐像素亮度表：透明像素按白纸处理（PDF 页面底色是白的）
  const luma = new Uint8Array(n)
  for (let i = 0; i < n; i += 1) {
    const p = i * 4
    const a = img.data[p + 3]
    if (a < 128) {
      luma[i] = 255
      continue
    }
    luma[i] = (img.data[p] * 299 + img.data[p + 1] * 587 + img.data[p + 2] * 114) / 1000
  }
  const isDark = (x: number, y: number): boolean => luma[y * w + x] < o.darkLuma

  // 一行（限定列范围）是否为纯黑条带
  const rowSolid = (y: number, x0: number, x1: number): boolean => {
    let dark = 0
    for (let x = x0; x < x1; x += 1) if (isDark(x, y)) dark += 1
    return dark / (x1 - x0) >= o.bandRatio
  }
  const colSolid = (x: number, y0: number, y1: number): boolean => {
    let dark = 0
    for (let y = y0; y < y1; y += 1) if (isDark(x, y)) dark += 1
    return dark / (y1 - y0) >= o.bandRatio
  }

  // 先按整行找上下边界，再在余下的行里按列找左右边界，最后用左右边界回头收紧上下边界
  let top = 0
  while (top < h && rowSolid(top, 0, w)) top += 1
  if (top >= h) return null // 整页全黑
  let bottom = h
  while (bottom > top && rowSolid(bottom - 1, 0, w)) bottom -= 1

  let left = 0
  while (left < w && colSolid(left, top, bottom)) left += 1
  if (left >= w) return null
  let right = w
  while (right > left && colSolid(right - 1, top, bottom)) right -= 1

  while (top < h && rowSolid(top, left, right)) top += 1
  while (bottom > top && rowSolid(bottom - 1, left, right)) bottom -= 1

  const keepW = (right - left) / w
  const keepH = (bottom - top) / h
  if (keepW < o.minKeep || keepH < o.minKeep) return null

  const trimTop = top / h
  const trimBottom = (h - bottom) / h
  const trimLeft = left / w
  const trimRight = (w - right) / w
  if (Math.max(trimTop, trimBottom, trimLeft, trimRight) < o.minTrim) return null

  // 纸面必须是浅色：把深色照片/封面整块裁掉一小圈的情况挡在外面
  let sum = 0
  let count = 0
  for (let y = top; y < bottom; y += 1) {
    const row = y * w
    for (let x = left; x < right; x += 1) {
      sum += luma[row + x]
      count += 1
    }
  }
  if (count === 0 || sum / count < o.paperLuma) return null

  // 向外留安全边：纸张边缘常有几像素的渐变，贴边切会露出黑线
  const inset = Math.max(1, Math.round(Math.min(w, h) * 0.004))
  const x0 = Math.max(0, left - inset)
  const y0 = Math.max(0, top - inset)
  const x1 = Math.min(w, right + inset)
  const y1 = Math.min(h, bottom + inset)
  return { x: x0 / w, y: y0 / h, width: (x1 - x0) / w, height: (y1 - y0) / h }
}

/** 两个区域是否算同一裁法（阈值 0.5%）：用来判断某页要不要沿用首页的临时裁边 */
export function samePaperBox(a: PaperBox | null, b: PaperBox | null): boolean {
  if (!a || !b) return a === b
  const e = 0.005
  return (
    Math.abs(a.x - b.x) < e &&
    Math.abs(a.y - b.y) < e &&
    Math.abs(a.width - b.width) < e &&
    Math.abs(a.height - b.height) < e
  )
}
