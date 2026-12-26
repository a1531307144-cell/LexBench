import { describe, expect, it } from 'vitest'
import type { PdfZoom } from './pdfLayout'
import {
  PAGE_GAP,
  PAGE_PAD_Y,
  ZOOM_MAX,
  ZOOM_MIN,
  clampZoom,
  currentPageIndex,
  isZoomEqual,
  reanchor,
  reanchorToPageTop,
  renderScale,
  resolveScale,
  stackPages,
  visibleRange,
  zoomByWheel,
  zoomFromValue,
  zoomPercentLabel,
  zoomToValue
} from './pdfLayout'

const A4 = { width: 595, height: 842 }
const box = { width: 1000, height: 800 }

describe('resolveScale', () => {
  it('适应宽度：铺满容器宽度（扣掉左右各 1px 边框）', () => {
    expect(resolveScale({ type: 'width' }, A4, box)).toBeCloseTo(998 / 595, 6)
  })

  it('适应整页：取宽高里较小的那个，高度还要扣掉页间距', () => {
    // 宽度方向：998/595 ≈ 1.68；高度方向：(800-14-2)/842 ≈ 0.93 → 取 0.93
    expect(resolveScale({ type: 'page' }, A4, box)).toBeCloseTo(784 / 842, 6)
    // 横版页在窄高容器里由宽度决定
    expect(resolveScale({ type: 'page' }, { width: 842, height: 595 }, { width: 600, height: 2000 })).toBeCloseTo(
      598 / 842,
      6
    )
  })

  it('固定比例原样返回；极小容器不跌破下限', () => {
    expect(resolveScale({ type: 'scale', value: 1.25 }, A4, box)).toBe(1.25)
    expect(resolveScale({ type: 'width' }, A4, { width: 10, height: 10 })).toBe(ZOOM_MIN)
  })
})

describe('stackPages', () => {
  it('页面自上而下堆叠：顶部留白、页间留间距、末页后换成底部留白', () => {
    const sizes = [A4, A4, { width: 842, height: 595 }]
    const s = stackPages(sizes, 1)
    const h = 842 + 2
    expect(s.boxes[0]).toEqual({ top: PAGE_PAD_Y, width: 597, height: h })
    expect(s.boxes[1].top).toBe(PAGE_PAD_Y + h + PAGE_GAP)
    expect(s.boxes[2].top).toBe(PAGE_PAD_Y + 2 * (h + PAGE_GAP))
    expect(s.boxes[2].width).toBe(844)
    expect(s.height).toBe(s.boxes[2].top + 597 + PAGE_PAD_Y)
    expect(s.maxWidth).toBe(844)
  })

  it('空文档高度为 0', () => {
    expect(stackPages([], 2)).toEqual({ boxes: [], height: 0, maxWidth: 0 })
  })
})

describe('visibleRange', () => {
  const { boxes } = stackPages([A4, A4, A4, A4, A4], 1)
  // 每页 top：14、872、1730、2588、3446；页高 844

  it('返回与视口相交的页面下标（闭区间）', () => {
    expect(visibleRange(boxes, 0, 800, 0)).toEqual({ first: 0, last: 0 })
    expect(visibleRange(boxes, 800, 800, 0)).toEqual({ first: 0, last: 1 })
    expect(visibleRange(boxes, 2600, 900, 0)).toEqual({ first: 3, last: 4 })
  })

  it('overscan 向两端各扩一段', () => {
    // 视口 900–1700，上下各扩 800 → 实际区间 100–2500；第三页顶在 2588 之外
    expect(visibleRange(boxes, 900, 800, 800)).toEqual({ first: 0, last: 2 })
  })

  it('滚过头/空文档不越界', () => {
    expect(visibleRange(boxes, 99999, 800, 0)).toEqual({ first: 4, last: 4 })
    expect(visibleRange([], 0, 800, 0)).toEqual({ first: 0, last: -1 })
  })
})

describe('currentPageIndex', () => {
  const { boxes } = stackPages([A4, A4, A4], 1)
  // 页顶：14、872、1730；页底：858、1716、2574

  it('读满三成（上限 160px）才算翻页：新页刚露头仍是上一页', () => {
    // 视口高 800：锚线 = scrollTop + 160
    expect(currentPageIndex(boxes, 0, 800)).toBe(0)
    // scrollTop=690：第二页顶在 182px 处已可见，但锚线 850 仍在第一页
    expect(currentPageIndex(boxes, 690, 800)).toBe(0)
    // 锚线 1720 已越过第二页底 1716 → 第三页
    expect(currentPageIndex(boxes, 1550, 800)).toBe(1)
    expect(currentPageIndex(boxes, 1570, 800)).toBe(2)
  })

  it('小视口按三成计算；锚线落在页间空隙取下一页；滚过末页取末页', () => {
    // 视口高 300：锚线 = scrollTop + 90
    expect(currentPageIndex(boxes, 760, 300)).toBe(0)
    expect(currentPageIndex(boxes, 800, 300)).toBe(1)
    // 间隙 858–872：scrollTop=770 → 锚线 860 落在间隙 → 第二页
    expect(currentPageIndex(boxes, 770, 300)).toBe(1)
    expect(currentPageIndex(boxes, 5000, 300)).toBe(2)
    expect(currentPageIndex([], 0, 300)).toBe(0)
  })
})

describe('renderScale', () => {
  it('不超过设备像素比，上限 3', () => {
    expect(renderScale(2, 500, 500)).toBe(2)
    expect(renderScale(4, 500, 500)).toBe(3)
    expect(renderScale(0, 500, 500)).toBe(1)
  })

  it('总像素超限时降倍率，但不低于 0.5', () => {
    // 4000×4000 CSS 像素 × dpr2 = 6400 万像素 > 2400 万 → sqrt(24e6 / 16e6) ≈ 1.22
    expect(renderScale(2, 4000, 4000)).toBeCloseTo(1.2247, 3)
    // 极端尺寸：算出来 0.3，夹到 0.5
    expect(renderScale(2, 12000, 12000)).toBe(0.5)
  })
})

describe('缩放后的阅读位置', () => {
  it('以指针为锚：指针下的内容点缩放后仍在指针下', () => {
    // 页内偏移 100、指针距视口顶 50、放大 2 倍 → (100+50)×2 − 50 = 250
    expect(reanchor(100, 50, 2)).toBe(250)
    expect(reanchor(100, 50, 0.5)).toBe(25)
    expect(reanchor(100, 0, 2)).toBe(200)
  })

  it('以页顶为锚：保持「读到本页的哪个位置」', () => {
    // 旧：页顶 100、滚动 350（页内 250）；新：页顶 500、放大 2 倍 → 500 + 500
    expect(reanchorToPageTop(350, 100, 500, 2)).toBe(1000)
    expect(reanchorToPageTop(350, 100, 500, 0.5)).toBe(625)
  })
})

describe('缩放设置的工具条序列化', () => {
  it('值 ↔ 设置可往返', () => {
    for (const z of [{ type: 'width' }, { type: 'page' }, { type: 'scale', value: 1.5 }] as const) {
      expect(isZoomEqual(zoomFromValue(zoomToValue(z))!, z)).toBe(true)
    }
    expect(zoomFromValue('abc')).toBeNull()
    expect(zoomFromValue('0')).toBeNull()
  })

  it('自由缩放后回显百分比；越界值被夹到区间内', () => {
    expect(zoomPercentLabel({ type: 'width' })).toBe('适应宽度')
    expect(zoomPercentLabel({ type: 'scale', value: 1.37 })).toBe('137%')
    expect(zoomPercentLabel({ type: 'scale', value: 1.2345 })).toBe('123.5%')
    expect(zoomFromValue('9999')).toEqual({ type: 'scale', value: ZOOM_MAX })
    expect(clampZoom(Number.NaN)).toBe(1)
    expect(clampZoom(-3)).toBe(ZOOM_MIN)
  })

  it('滚轮缩放：向下滚放大/缩小、限幅、任何设置下都能转入自由缩放', () => {
    const scaleOf = (z: PdfZoom): number => (z.type === 'scale' ? z.value : Number.NaN)
    expect(zoomByWheel({ type: 'width' }, -100).type).toBe('scale')
    expect(scaleOf(zoomByWheel({ type: 'scale', value: 1 }, -100))).toBeGreaterThan(1)
    expect(scaleOf(zoomByWheel({ type: 'scale', value: 1 }, 100))).toBeLessThan(1)
    // 一格 100 与连发十格 10 累计一致（指数）
    let z: PdfZoom = { type: 'scale', value: 1 }
    for (let i = 0; i < 10; i += 1) z = zoomByWheel(z, -10)
    expect(scaleOf(z)).toBeCloseTo(scaleOf(zoomByWheel({ type: 'scale', value: 1 }, -100)), 9)
    expect(scaleOf(zoomByWheel({ type: 'scale', value: 4 }, -100000))).toBe(ZOOM_MAX)
    expect(scaleOf(zoomByWheel({ type: 'scale', value: 0.1 }, 100000))).toBe(ZOOM_MIN)
  })
})
