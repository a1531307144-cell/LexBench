// PDF 阅读引擎的版式数学（纯函数）：渲染层 PdfViewer 与单测共用，不碰 DOM。
// 单位约定：页面尺寸与坐标都是 CSS 像素；「缩放 = 1」指 1 PDF 点 = 1 CSS 像素。

/** 一页在缩放 = 1 时的显示尺寸（已含页面自身的旋转与裁边） */
export interface PageSize {
  width: number
  height: number
}

/**
 * 缩放设置。
 * width=适应宽度；page=适应整页；scale=固定比例（1 = 100%）。
 * 序列化成工具条下拉的值时：'page-width' / 'page-fit' / 数字字符串。
 */
export type PdfZoom = { type: 'width' } | { type: 'page' } | { type: 'scale'; value: number }

/** 缩放区间：10%–400% */
export const ZOOM_MIN = 0.1
export const ZOOM_MAX = 4

/** 页面边框（每侧 1px）——版式与渲染都要把它算进去 */
export const PAGE_BORDER = 1

/** 版式常量：页间距、上下留白 */
export const PAGE_GAP = 14
export const PAGE_PAD_Y = 14

/** 单张画布的像素上限（约 2400 万像素 ≈ 96MB RGBA）：高分屏上放大超大开本时封顶，避免显存被打爆 */
export const MAX_CANVAS_PIXELS = 24_000_000

export function clampZoom(z: number): number {
  if (!Number.isFinite(z)) return 1
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z))
}

export function isZoomEqual(a: PdfZoom, b: PdfZoom): boolean {
  if (a.type !== b.type) return false
  return a.type !== 'scale' || b.type !== 'scale' || a.value === b.value
}

/** 工具条下拉的值 ↔ 缩放设置 */
export function zoomToValue(z: PdfZoom): string {
  return z.type === 'scale' ? String(Math.round(z.value * 100)) : z.type === 'width' ? 'page-width' : 'page-fit'
}

export function zoomFromValue(v: string): PdfZoom | null {
  if (v === 'page-width') return { type: 'width' }
  if (v === 'page-fit') return { type: 'page' }
  const n = Number(v)
  if (!Number.isFinite(n) || n <= 0) return null
  return { type: 'scale', value: clampZoom(n / 100) }
}

/** 缩放百分比标签：整数百分比；带小数时保留一位（自由缩放后的回显） */
export function zoomPercentLabel(z: PdfZoom): string {
  if (z.type === 'width') return '适应宽度'
  if (z.type === 'page') return '适应页面'
  const pct = z.value * 100
  return `${Math.round(pct) === pct ? Math.round(pct) : Math.round(pct * 10) / 10}%`
}

/** Ctrl+滚轮/双指捏合：按滚动量做指数缩放，与浏览器缩放的手感一致 */
export function zoomByWheel(z: PdfZoom, deltaY: number): PdfZoom {
  const current = z.type === 'scale' ? z.value : 1
  return { type: 'scale', value: clampZoom(current * Math.exp(-clampDelta(deltaY) * 0.0025)) }
}

function clampDelta(d: number): number {
  // 触控板会连发小 delta、鼠标滚轮一格 ±100+：限幅避免一次事件跨度过大
  return Math.min(120, Math.max(-120, Number.isFinite(d) ? d : 0))
}

/**
 * 把缩放设置换算成实际比例。
 * box = 滚动容器的可视尺寸；pageSize = 缩放 1 时单页的显示尺寸。
 */
export function resolveScale(zoom: PdfZoom, pageSize: PageSize, box: PageSize): number {
  if (zoom.type === 'scale') return zoom.value
  const availW = box.width - PAGE_BORDER * 2
  if (zoom.type === 'width') return Math.max(ZOOM_MIN, availW / pageSize.width)
  const availH = box.height - PAGE_GAP - PAGE_BORDER * 2
  const s = Math.min(availW / pageSize.width, availH / pageSize.height)
  return Math.max(ZOOM_MIN, s)
}

/** 页面在文档流中的位置（含边框的外框） */
export interface PageBox {
  /** 外框顶边到内容区顶部的距离 */
  top: number
  /** 外框宽高（含边框） */
  width: number
  height: number
}

export interface PageStack {
  boxes: PageBox[]
  /** 内容区总高 */
  height: number
  /** 最宽一页的外框宽（水平居中与横向滚动范围用） */
  maxWidth: number
}

/** 纵向连续滚动：页面自上而下堆叠，页间留 PAGE_GAP，顶部留 PAGE_PAD_Y */
export function stackPages(sizes: readonly PageSize[], scale: number, padTop = PAGE_PAD_Y): PageStack {
  const boxes: PageBox[] = []
  let top = padTop
  let maxWidth = 0
  for (const size of sizes) {
    const width = size.width * scale + PAGE_BORDER * 2
    const height = size.height * scale + PAGE_BORDER * 2
    boxes.push({ top, width, height })
    maxWidth = Math.max(maxWidth, width)
    top += height + PAGE_GAP
  }
  // 末页之后不再留页间距，换成底部留白
  const height = boxes.length ? boxes[boxes.length - 1].top + boxes[boxes.length - 1].height + padTop : 0
  return { boxes, height, maxWidth }
}

/** 可视区间（含两端各 overscan 像素的预渲染余量）；空文档返回 first > last */
export function visibleRange(
  boxes: readonly PageBox[],
  scrollTop: number,
  viewHeight: number,
  overscan: number
): { first: number; last: number } {
  if (!boxes.length) return { first: 0, last: -1 }
  const lo = scrollTop - overscan
  const hi = scrollTop + viewHeight + overscan
  // 页面按 top 升序：二分找第一个底边越过 lo 的页
  let a = 0
  let b = boxes.length - 1
  while (a < b) {
    const mid = (a + b) >> 1
    if (boxes[mid].top + boxes[mid].height <= lo) a = mid + 1
    else b = mid
  }
  const first = a
  let c = first
  let d = boxes.length - 1
  while (c < d) {
    const mid = (c + d + 1) >> 1
    if (boxes[mid].top < hi) c = mid
    else d = mid - 1
  }
  return { first, last: c }
}

/**
 * 当前页：覆盖「锚线」的那一页。锚线在视口顶部往下 anchorPx 处——
 * 新一页刚露头时还算上一页，读过三成（上限 160px）才算翻过去，与阅读直觉一致。
 * 锚线落在页间空隙取下一页；滚过末页取末页。
 */
export function currentPageIndex(
  boxes: readonly PageBox[],
  scrollTop: number,
  viewHeight: number
): number {
  if (!boxes.length) return 0
  const anchor = scrollTop + Math.min(viewHeight * 0.3, 160)
  for (let i = 0; i < boxes.length; i += 1) {
    const b = boxes[i]
    if (b.top + b.height > anchor) return i
  }
  return boxes.length - 1
}

/**
 * 实际渲染倍率（设备像素 / CSS 像素）：不超过设备像素比，并封顶使画布总像素不超过 maxPixels。
 * 返回值至少 0.5——再低字就糊得没法看了，宁可让画布超一点。
 */
export function renderScale(
  dpr: number,
  cssWidth: number,
  cssHeight: number,
  maxPixels = MAX_CANVAS_PIXELS
): number {
  const base = Math.max(1, Math.min(3, dpr || 1))
  const px = Math.max(1, cssWidth) * Math.max(1, cssHeight)
  if (px * base * base <= maxPixels) return base
  return Math.max(0.5, Math.sqrt(maxPixels / px))
}

/**
 * 缩放/版式变化后保持阅读位置：页内偏移按比例缩放，指针位置不变时以指针为锚。
 * offset = 旧滚动位置相对旧页顶的偏移；pointerOffset = 锚点距视口顶/左的距离（以页顶为锚时为 0）。
 * 推导：指针下的内容坐标 = offset + pointerOffset，缩放后为 (offset + pointerOffset)·ratio，
 * 新偏移要让指针仍落在该坐标上 → 减回 pointerOffset。
 */
export function reanchor(offset: number, pointerOffset: number, ratio: number): number {
  return offset * ratio + pointerOffset * (ratio - 1)
}

/** 缩放后新滚动位置（以页顶为锚，保持「读到本页的哪个位置」） */
export function reanchorToPageTop(oldScrollTop: number, oldBoxTop: number, newBoxTop: number, ratio: number): number {
  return newBoxTop + reanchor(oldScrollTop - oldBoxTop, 0, ratio)
}

/** 设备像素比：渲染层取值入口（便于单测替换），上限 3 */
export function clampDpr(dpr: number): number {
  return Math.max(1, Math.min(3, dpr || 1))
}
