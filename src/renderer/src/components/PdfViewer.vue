<script setup lang="ts">
// 自研 PDF 阅读器：纵向连续滚动 + 虚拟化（只渲染视口上下各一屏内的页面）。
//
// 与外壳（ReadingView）的契约：
// - zoom 是受控属性：滚轮/捏合缩放时发 update:zoom，由外壳改回属性后再排版；
// - 当前页由滚动位置决定，变化时发 update:page（工具条与阅读进度跟着走）；
// - 打不开 / 屏内多页渲染失败 / 用户点「改用系统阅读器」→ 发 fallback，外壳切回内置阅读器。
//
// 资源与 worker 的加载都在 composables/pdfEngine.ts（跨实例共享），这里只管版式与渲染调度。
import { nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import type { PageViewport, PDFPageProxy, RefProxy, RenderTask, TextContent } from 'pdfjs-dist'
import type { PageBox, PageSize, PdfZoom } from '@shared/pdfLayout'
import {
  PAGE_PAD_Y,
  currentPageIndex,
  reanchor,
  renderScale,
  resolveScale,
  stackPages,
  visibleRange,
  zoomByWheel
} from '@shared/pdfLayout'
import { detectPaperBox, samePaperBox, type PaperBox } from '@shared/pdfTrim'
import { loadPdfJs, openPdfDocument, type PdfHandle, type PdfJs } from '../composables/pdfEngine'

const props = withDefaults(
  defineProps<{
    /** 文档 id：多窗同开时共用一份解析 */
    docId: number
    /** PDF 原件字节 */
    blob: Blob
    zoom: PdfZoom
    /** 打开后定位到的页（1 基） */
    initialPage?: number
    /** 裁边：只显示扫描页的纸张区域 */
    trim?: boolean
  }>(),
  { initialPage: 1, trim: false }
)

const emit = defineEmits<{
  'update:page': [page: number]
  'update:zoom': [zoom: PdfZoom]
  loaded: [pages: number]
  /**
   * reason = 'load' 时带 sticky：true 表示问题出在文件本身（损坏、加密），外壳据此记住
   * 「这份文档用兼容模式」；false（引擎自身没起来）只这一次回退，下次打开仍先试自研引擎
   */
  fallback: [reason: 'load' | 'render', message: string, sticky?: boolean]
  /** 检测到页面自带黑框（外壳据此提示可以开「裁边」） */
  'black-frame': []
}>()

// ---------- 响应式状态（进模板的） ----------

const rootEl = ref<HTMLElement | null>(null)
const status = ref<'loading' | 'ready'>('loading')
const loadPercent = ref<number | null>(null)
/** 每页在缩放 = 1 时的显示尺寸（已含裁边） */
const pages = ref<PageSize[]>([])
const boxes = ref<PageBox[]>([])
const scale = ref(1)
const contentHeight = ref(0)
const contentWidth = ref(0)
const curPage = ref(0)
/** 已挂载（参与渲染）的页面下标闭区间 */
const mountFirst = ref(0)
const mountLast = ref(-1)
const viewW = ref(0)
const viewH = ref(0)
/** 已有最新画布的页（否则显示白纸占位） */
const readyPages = reactive(new Set<number>())
const failedPages = reactive(new Set<number>())
/** 各页渲染失败的原因（悬停「这一页未能显示」可见，便于定位问题文件） */
const failedReason = reactive(new Map<number, string>())
/** 显示「这一页可能是空白，或未能正确显示」提示的页；-1 = 不显示 */
const blankHintPage = ref(-1)

// ---------- 引擎状态（不进模板） ----------

interface PageInfo {
  page: PDFPageProxy
  /** 缩放 = 1 的整页视口 */
  vp: PageViewport
}
interface CachedCanvas {
  canvas: HTMLCanvasElement
  key: string
  /** 画布对应的 CSS 缩放：缩放过渡期用它把旧画面按比例撑满新尺寸 */
  cssScale: number
  px: number
  usedAt: number
}

let handle: PdfHandle | null = null
let lib: PdfJs | null = null
const pageCache = new Map<number, Promise<PageInfo>>()
const textCache = new Map<number, Promise<TextContent>>()
/** 每页在缩放 = 1 时的整页尺寸（未裁边） */
const baseSizes: PageSize[] = []
/** 每页的 userUnit（个别大图 PDF 用它放大页面单位；文本层换算字号要用） */
const units: number[] = []
/** 每页的纸张区域；值为 null 表示探测过、没有可裁的黑边 */
const cropCache = new Map<number, PaperBox | null>()
/** 尚未逐页探测时，全文档沿用的裁法（来自第一张探测的页） */
let provisionalCrop: PaperBox | null = null
const canvasHosts = new Map<number, HTMLElement>()
const textHosts = new Map<number, HTMLElement>()
const linkHosts = new Map<number, HTMLElement>()
const canvasCache = new Map<number, CachedCanvas>()
let canvasPixels = 0
let useCounter = 0
/** 已渲染画布的像素预算（约 1.4 亿字节）：超出后淘汰最久未用的屏外页 */
const CANVAS_PIXEL_BUDGET = 36_000_000
const jobs = new Map<number, RenderTask>()
const MAX_ACTIVE = 2
/**
 * 同一页上的渲染必须串行：pdfjs 不支持同一页并发跑两个渲染任务——
 * 裁边探测（低分辨率整页）与正文渲染撞在一起会互相打断（正文空白或一直挂起）。
 */
const pageLocks = new Map<number, Promise<unknown>>()
/** 已排队的正文渲染（含等锁中的） */
const pendingRenders = new Set<number>()
function withPageLock<T>(i: number, fn: () => Promise<T>): Promise<T> {
  const prev = pageLocks.get(i) ?? Promise.resolve()
  const run = prev.catch(() => undefined).then(fn)
  pageLocks.set(i, run)
  void run
    .finally(() => {
      if (pageLocks.get(i) === run) pageLocks.delete(i)
    })
    .catch(() => undefined)
  return run
}
/** 文档切换/卸载时递增：让在途的异步任务全部作废 */
let loadSeq = 0
let pendingPage = Math.max(1, Math.round(props.initialPage || 1))
let pendingScroll: { page: number; top: number; left: number } | null = null
/** 滚轮缩放的锚点（指针相对滚动容器的位置） */
let zoomAnchor: { x: number; y: number } | null = null
let rerenderTimer: ReturnType<typeof setTimeout> | undefined
let scrollRaf = 0
let ro: ResizeObserver | null = null
let hintDismissed = false
let blackFrameReported = false

function errText(e: unknown): string {
  if (e instanceof Error) {
    if (e.name === 'PasswordException') return '这份 PDF 已加密，暂时无法打开'
    if (e.name === 'InvalidPDFException') return '文件不是有效的 PDF，或已损坏'
    return e.message
  }
  return String(e ?? '')
}

const dpr = (): number => window.devicePixelRatio || 1

// ---------- 页面信息 ----------

function getPage(i: number): Promise<PageInfo> {
  let p = pageCache.get(i)
  if (!p) {
    p = handle!.doc.getPage(i + 1).then((page) => ({ page, vp: page.getViewport({ scale: 1 }) }))
    pageCache.set(i, p)
  }
  return p
}

function getText(i: number): Promise<TextContent> {
  let p = textCache.get(i)
  if (!p) {
    p = getPage(i).then((info) => info.page.getTextContent())
    textCache.set(i, p)
  }
  return p
}

function cropOf(i: number): PaperBox | null {
  if (!props.trim) return null
  if (cropCache.has(i)) return cropCache.get(i) ?? null
  return provisionalCrop
}

/** 记下某页的整页信息（尺寸 / userUnit），并按当前裁法刷新它的显示尺寸 */
function adoptInfo(i: number, info: PageInfo): void {
  baseSizes[i] = { width: info.vp.width, height: info.vp.height }
  units[i] = info.vp.userUnit || 1
  applySize(i)
}

function applySize(i: number): void {
  const base = baseSizes[i]
  if (!base || !pages.value[i]) return
  const crop = cropOf(i)
  pages.value[i] = {
    width: base.width * (crop ? crop.width : 1),
    height: base.height * (crop ? crop.height : 1)
  }
}

/**
 * 某页在缩放 s 下的视口。
 * 裁边通过视口偏移实现：把纸张区域的左上角挪到画布原点，页面本身不动。
 * shown = 交给画布的（已偏移）；full = 整页的（文本层与链接定位要用整页坐标）。
 */
function viewportsFor(info: PageInfo, i: number, s: number): { shown: PageViewport; full: PageViewport } {
  const full = info.page.getViewport({ scale: s })
  const crop = cropOf(i)
  if (!crop) return { shown: full, full }
  const shown = info.page.getViewport({
    scale: s,
    offsetX: -crop.x * full.width,
    offsetY: -crop.y * full.height
  })
  return { shown, full }
}

// ---------- 打开文档 ----------

/** 打开文档的时限：worker 假死又没报错时，不能永远停在「正在加载」上 */
const OPEN_TIMEOUT_MS = 60_000

/** 这份文件本身的问题（损坏、加密）：只有这类失败才值得把文档记成「用兼容模式」 */
function isDocumentFault(e: unknown): boolean {
  return e instanceof Error && (e.name === 'InvalidPDFException' || e.name === 'PasswordException')
}

async function open(): Promise<void> {
  const seq = ++loadSeq
  status.value = 'loading'
  loadPercent.value = null
  resetEngine()
  let timer: ReturnType<typeof setTimeout> | undefined
  // 解析结果没人接（超时、或引擎库自己加载失败）时，到货即释放
  let abandoned = true
  try {
    const opening = openPdfDocument(props.docId, props.blob, (loaded, total) => {
      if (seq === loadSeq && total) loadPercent.value = Math.min(1, loaded / total)
    })
    opening.then(
      (late) => {
        if (abandoned) late.release()
      },
      () => undefined
    )
    const [engine, h] = await Promise.all([
      loadPdfJs(),
      Promise.race([
        opening,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('加载超时')), OPEN_TIMEOUT_MS)
        })
      ])
    ])
    clearTimeout(timer)
    if (seq !== loadSeq) {
      h.release()
      return
    }
    abandoned = false
    lib = engine
    handle = h
    const total = h.doc.numPages
    if (total < 1) throw new Error('文档没有页面')
    const start = Math.min(Math.max(1, pendingPage), total)
    const first = await getPage(start - 1)
    if (seq !== loadSeq) return
    adoptInfo(start - 1, first)
    // 先按起始页的尺寸给全部页面占位，立刻出第一屏；其余页的真实尺寸后台补
    pages.value = Array.from({ length: total }, () => ({
      width: first.vp.width,
      height: first.vp.height
    }))
    units[start - 1] = first.vp.userUnit || 1

    if (props.trim) {
      // 裁边开着：先探起始页，定出全文档的临时裁法
      provisionalCrop = await probeCrop(start - 1).catch(() => null)
      if (seq !== loadSeq) return
      applySize(start - 1)
    }

    status.value = 'ready'
    await nextTick()
    layout(false)
    await nextTick()
    goToPage(start)
    updateMount()
    emit('loaded', total)
    void fillSizes(seq)
    if (!props.trim) {
      // 裁边没开也探一次起始页：页面自带黑框时提示用户可以开。
      // 排在正文渲染之后（同一页的渲染串行），不拖慢第一屏
      void probeCrop(start - 1)
        .then((box) => {
          if (seq === loadSeq && box && !blackFrameReported) {
            blackFrameReported = true
            emit('black-frame')
          }
        })
        .catch(() => {})
    }
  } catch (e) {
    clearTimeout(timer)
    // 引擎自身没起来（worker 异常、加载超时）属于临时故障：这次回退，但不让外壳记住
    if (seq === loadSeq) emit('fallback', 'load', errText(e), isDocumentFault(e))
  }
}

/** 后台取其余页面的真实尺寸（分批，避免大部头一次性压满主线程） */
async function fillSizes(seq: number): Promise<void> {
  const total = pages.value.length
  const CHUNK = 64
  for (let from = 0; from < total; from += CHUNK) {
    if (seq !== loadSeq) return
    const count = Math.min(CHUNK, total - from)
    // 一页取不到不影响其它页：按各自的尺寸补齐，坏页保持占位尺寸
    const infos = await Promise.all(
      Array.from({ length: count }, (_, k) => getPage(from + k).catch(() => null))
    ).catch(() => [] as Array<PageInfo | null>)
    if (seq !== loadSeq) return
    let changed = false
    infos.forEach((info, k) => {
      if (!info) return
      const i = from + k
      const before = pages.value[i]
      adoptInfo(i, info)
      const after = pages.value[i]
      if (before && (Math.abs(before.width - after.width) > 0.5 || Math.abs(before.height - after.height) > 0.5)) {
        changed = true
      }
    })
    if (changed) {
      layout(true)
      // 页高变了，屏内是哪几页也跟着变：滚动位置没动时不会有 scroll 事件，得主动重算
      void nextTick(updateMount)
    }
  }
  if (props.trim) await probeMounted(seq)
}

// 探测图的宽度（像素）。检测精度是 1 个像素，裁边后会留 1 像素的安全边：
// 480 宽时约占页宽 0.2%，常见显示宽度下是 2 像素左右的细线；再宽收益不大
const PROBE_WIDTH = 480
/** 低分辨率渲染整页，检测纸张区域；结果按页缓存（与正文渲染同页串行，见 withPageLock） */
function probeCrop(i: number): Promise<PaperBox | null> {
  return withPageLock(i, () => probeCropLocked(i))
}

async function probeCropLocked(i: number): Promise<PaperBox | null> {
  const seq = loadSeq
  const info = await getPage(i)
  const k = PROBE_WIDTH / info.vp.width
  const canvas = document.createElement('canvas')
  canvas.width = Math.max(8, Math.round(info.vp.width * k))
  canvas.height = Math.max(8, Math.round(info.vp.height * k))
  // 上下文由这里创建：之后读像素要用同一个（属性必须完全一致，否则取不回来）
  const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true })
  if (!ctx) return null
  await info.page
    .render({ canvas, canvasContext: ctx, viewport: info.page.getViewport({ scale: k }), background: 'white' })
    .promise
  const box = detectPaperBox({
    data: ctx.getImageData(0, 0, canvas.width, canvas.height).data,
    width: canvas.width,
    height: canvas.height
  })
  if (seq !== loadSeq) return null
  cropCache.set(i, box)
  return box
}

/** 裁边开着时，把屏内各页逐页探一遍：与临时裁法不同的页按自己的裁法重排 */
async function probeMounted(seq: number): Promise<void> {
  if (!props.trim) return
  for (let i = mountFirst.value; i <= mountLast.value; i += 1) {
    if (seq !== loadSeq || !props.trim) return
    if (cropCache.has(i)) continue
    const box = await probeCrop(i).catch(() => null)
    if (seq !== loadSeq || !props.trim) return
    if (samePaperBox(box, provisionalCrop)) continue
    applySize(i)
    layout(true)
    scheduleRender()
  }
}

// ---------- 版式 ----------

function layout(keepPosition: boolean): void {
  const el = rootEl.value
  const w = el?.clientWidth ?? viewW.value
  const h = el?.clientHeight ?? viewH.value
  const ref = pages.value[curPage.value] ?? pages.value[0]
  const s = ref ? resolveScale(props.zoom, ref, { width: w, height: h }) : 1
  const ratio = s / scale.value

  // 记下锚点（保持「读到哪一页的哪个位置」；滚轮缩放时以指针为锚）：
  // offsetX/Y = 视口左上角相对锚点页左上角的偏移；px/py = 指针相对视口左上角的偏移
  let anchorPage = curPage.value
  let offsetX = 0
  let offsetY = 0
  let px = 0
  let py = 0
  if (keepPosition && el && boxes.value.length) {
    const top = el.scrollTop
    if (zoomAnchor) {
      // zoomAnchor 存的已经是「相对滚动容器左上角」的偏移，直接用（再减容器自身的屏幕偏移就错了）
      const y = top + zoomAnchor.y
      const hit = boxes.value.findIndex((b) => y >= b.top && y < b.top + b.height)
      if (hit >= 0) anchorPage = hit
      px = zoomAnchor.x
      py = zoomAnchor.y
    }
    const old = boxes.value[anchorPage]
    offsetX = el.scrollLeft - (contentWidth.value - old.width) / 2
    offsetY = top - old.top
  }
  zoomAnchor = null

  scale.value = s
  const stack = stackPages(pages.value, s)
  boxes.value = stack.boxes
  contentHeight.value = stack.height
  contentWidth.value = Math.max(stack.maxWidth, w)

  if (keepPosition && el && stack.boxes.length) {
    const pageLeft = (contentWidth.value - stack.boxes[anchorPage].width) / 2
    pendingScroll = {
      page: anchorPage,
      top: reanchor(offsetY, py, ratio),
      left: pageLeft + reanchor(offsetX, px, ratio)
    }
    void nextTick(applyPendingScroll)
  }
  refreshStale()
}

function applyPendingScroll(): void {
  const el = rootEl.value
  const p = pendingScroll
  pendingScroll = null
  if (!el || !p) return
  const b = boxes.value[p.page]
  if (!b) return
  el.scrollTop = Math.max(0, b.top + p.top)
  el.scrollLeft = Math.max(0, p.left)
}

/**
 * 版式变了之后，屏内还顶着旧画布的页：只是缩放变了就先把旧画面按比例撑满新尺寸顶上
 * （等新画布画好再换）；裁法变了则直接藏起来换成白纸占位——旧画面裁的区域已经不对了。
 */
function refreshStale(): void {
  for (const [i, c] of canvasCache) {
    if (!isMounted(i) || c.key === keyOf(i)) continue
    if (cropPart(c.key) !== cropPart(keyOf(i))) {
      c.canvas.style.visibility = 'hidden'
      readyPages.delete(i)
    } else {
      c.canvas.style.transform = `scale(${scale.value / c.cssScale})`
    }
  }
}

const cropPart = (key: string): string => key.split('|')[2]

// ---------- 滚动 / 可视区间 ----------

function onScroll(): void {
  if (scrollRaf) return
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0
    updateMount()
  })
}

function updateMount(): void {
  const el = rootEl.value
  if (!el || status.value !== 'ready' || !boxes.value.length) return
  const r = visibleRange(boxes.value, el.scrollTop, el.clientHeight, el.clientHeight)
  mountFirst.value = r.first
  mountLast.value = r.last
  const p = currentPageIndex(boxes.value, el.scrollTop, el.clientHeight)
  if (p !== curPage.value) {
    curPage.value = p
    emit('update:page', p + 1)
  }
  scheduleRender()
  if (props.trim) void probeMounted(loadSeq)
}

function isMounted(i: number): boolean {
  return i >= mountFirst.value && i <= mountLast.value
}

function goToPage(page1: number): void {
  const p = Math.max(1, Math.round(page1))
  // 还没就绪时页面列表是空的：不钳上限（open() 会按真实页数夹紧），否则加载中跳页会被吞掉
  pendingPage = status.value === 'ready' ? Math.min(p, Math.max(1, pages.value.length)) : p
  if (status.value !== 'ready') return
  const el = rootEl.value
  const b = boxes.value[pendingPage - 1]
  if (!el || !b) return
  zoomAnchor = null
  el.scrollTop = Math.max(0, b.top - PAGE_PAD_Y)
  updateMount()
}

// ---------- 渲染调度 ----------

/**
 * 交给 pdfjs 的画布至少这么宽（物理像素）。缩得很小时不往小画布上画，显示时由浏览器缩放：
 * 实测在部分图形状态下，把大图大幅缩小画到一个很小的画布上会得到错的内容（全白或错位），
 * 而且留足像素也让小缩放下的字更清楚。
 */
const MIN_BACKING_WIDTH = 320

/** 一页画布的实际渲染倍率（设备像素 / CSS 像素） */
function backingScale(cssW: number, cssH: number): number {
  return Math.max(renderScale(dpr(), cssW, cssH), MIN_BACKING_WIDTH / Math.max(1, cssW))
}

/** 一页画布的「身份」：缩放、设备像素倍率、裁法任一变化都需要重画 */
function keyOf(i: number): string {
  const p = pages.value[i]
  const s = scale.value
  const rs = p ? backingScale(p.width * s, p.height * s) : 1
  const crop = cropOf(i)
  return `${s.toFixed(4)}|${rs.toFixed(4)}|${crop ? `${crop.x},${crop.y},${crop.width},${crop.height}` : ''}`
}

function fresh(i: number): boolean {
  const c = canvasCache.get(i)
  return !!c && c.key === keyOf(i)
}

/**
 * 重排待渲染队列：取消范围外的在途任务，优先渲染离当前页最近的。
 * 失败页不自动重排（页面上给「改用系统阅读器」）。
 */
function scheduleRender(): void {
  // 滚轮还在连续缩放：等防抖到期再统一重排（中间比例的画面画出来也是作废）
  if (rerenderTimer) return
  if (status.value !== 'ready' || !handle) return
  for (const [i, task] of jobs) {
    if (!isMounted(i)) {
      jobs.delete(i)
      task.cancel()
    }
  }
  const need: number[] = []
  for (let i = mountFirst.value; i <= mountLast.value; i += 1) {
    if (!jobs.has(i) && !pendingRenders.has(i) && !failedPages.has(i) && !fresh(i)) need.push(i)
  }
  need.sort((a, b) => Math.abs(a - curPage.value) - Math.abs(b - curPage.value))
  // 在途数按「已排队的渲染」算：pdfjs 的任务对象要等页面信息到了才建得出来
  while (pendingRenders.size < MAX_ACTIVE && need.length) {
    void renderPage(need.shift() as number)
  }
  evict()
}

/** 滚轮连续缩放时攒一攒再重绘：中间比例的画面画出来也是作废 */
function scheduleRerenderSoon(): void {
  clearTimeout(rerenderTimer)
  rerenderTimer = setTimeout(() => {
    rerenderTimer = undefined
    scheduleRender()
  }, 120)
}

function renderPage(i: number): Promise<void> {
  pendingRenders.add(i)
  return withPageLock(i, () => renderPageLocked(i))
    .catch(() => undefined)
    .finally(() => {
      pendingRenders.delete(i)
      // 每次尝试结束后重排一遍，且必须等这一页让出「在途」名额之后：
      // 画的过程中缩放/裁边变了的结果会作废，只有在这里重新排队才不会被自己挡住
      if (rerenderTimer) return // 缩放还在连续变化：等防抖到期再统一重排
      scheduleRender()
    })
}

async function renderPageLocked(i: number): Promise<void> {
  const seq = loadSeq
  const key = keyOf(i)
  let task: RenderTask | null = null
  try {
    // 排队等锁的期间页面可能已经滚出屏
    if (!isMounted(i)) return
    const info = await getPage(i)
    if (seq !== loadSeq || key !== keyOf(i)) return
    const s = scale.value
    const { shown, full } = viewportsFor(info, i, s)
    const cssW = pages.value[i].width * s
    const cssH = pages.value[i].height * s
    const rs = backingScale(cssW, cssH)
    const canvas = document.createElement('canvas')
    canvas.width = Math.max(1, Math.round(cssW * rs))
    canvas.height = Math.max(1, Math.round(cssH * rs))
    canvas.className = 'pdfv-canvas'
    canvas.style.width = `${cssW}px`
    canvas.style.height = `${cssH}px`
    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true })
    if (!ctx) throw new Error('无法创建页面画布')
    task = info.page.render({
      canvas,
      canvasContext: ctx,
      viewport: shown,
      // 设备像素倍率：视口按 CSS 像素排版，画布按物理像素画
      transform: [rs, 0, 0, rs, 0, 0],
      background: 'white'
    })
    jobs.set(i, task)
    await task.promise
    if (seq !== loadSeq || jobs.get(i) !== task) return
    jobs.delete(i)
    if (key !== keyOf(i)) {
      // 画的过程中缩放/裁边变了：结果作废，按新设置重排（在 renderPage 的收尾里）
      return
    }
    // 换上新画布；旧画布可能还顶着屏，要从页面上撤下来之后才能归零释放
    const old = canvasCache.get(i)
    if (old) {
      canvasPixels -= old.px
      canvasCache.delete(i)
    }
    canvasCache.set(i, { canvas, key, cssScale: s, px: canvas.width * canvas.height, usedAt: ++useCounter })
    canvasPixels += canvas.width * canvas.height
    attachCanvas(i)
    if (old && !old.canvas.isConnected) {
      old.canvas.width = 0
      old.canvas.height = 0
    }
    readyPages.add(i)
    void renderOverlays(i, full)
    void checkBlank(i, info, canvas)
    evict()
  } catch (e) {
    // 任务已被从队列里撤下 = 主动取消（滚出屏 / 换文档），不算失败
    const cancelled = task !== null && jobs.get(i) !== task
    if (task !== null && !cancelled) jobs.delete(i)
    if (seq !== loadSeq || cancelled) return
    // 取不到页面信息、建不了画布、render() 同步抛错时 task 还是 null，同样按失败处理。
    // 不标记的话这一页既不提示也没有重试上限：收尾的重排会立刻把它再排一遍，而这条链路全是
    // 微任务（取页面信息的 promise 已缓存成拒绝态），事件循环被饿死，整个窗口直接卡住
    failedPages.add(i)
    failedReason.set(i, errText(e))
    readyPages.delete(i)
    // 屏内多页渲染失败：判定引擎对这份文件无能为力，交给外壳回退
    let failed = 0
    for (let k = mountFirst.value; k <= mountLast.value; k += 1) if (failedPages.has(k)) failed += 1
    if (failed >= 2) emit('fallback', 'render', errText(e))
  }
}

function attachCanvas(i: number): void {
  const host = canvasHosts.get(i)
  const c = canvasCache.get(i)
  if (!host || !c || c.key !== keyOf(i)) return
  c.canvas.style.transform = ''
  c.canvas.style.visibility = ''
  c.usedAt = ++useCounter
  if (host.firstElementChild !== c.canvas) host.replaceChildren(c.canvas)
}

function dropCanvas(i: number): void {
  const c = canvasCache.get(i)
  if (!c) return
  canvasPixels -= c.px
  canvasCache.delete(i)
  // 还挂在页面上的画布不能动（归零会当场变空白）
  if (c.canvas.isConnected) return
  // 归零尺寸立即释放位图内存
  c.canvas.width = 0
  c.canvas.height = 0
}

function evict(): void {
  // 先丢已经过期（缩放/裁边变了）且不在屏的
  for (const i of [...canvasCache.keys()]) {
    if (canvasCache.get(i)?.key !== keyOf(i) && !isMounted(i)) dropCanvas(i)
  }
  if (canvasPixels <= CANVAS_PIXEL_BUDGET) return
  const order = [...canvasCache.entries()]
    .filter(([i]) => !isMounted(i))
    .sort((a, b) => a[1].usedAt - b[1].usedAt)
  for (const [i] of order) {
    if (canvasPixels <= CANVAS_PIXEL_BUDGET) break
    dropCanvas(i)
  }
}

/** 登记过的容器节点重复登记（模板每次重渲染都会调）时不做任何事：否则已出图的页会跟着每次
 *  重渲染重建一遍文本层与链接热区。链接容器是三个里最后挂上的——页滚回屏内、它换成新节点时，
 *  画布若还是现成的就直接放回去，并重建文本层与链接热区 */
function setHost(map: Map<number, HTMLElement>, i: number, el: unknown): void {
  const node = (el as HTMLElement | null) ?? null
  if (!node) {
    map.delete(i)
    return
  }
  if (map.get(i) === node) return
  map.set(i, node)
  if (map === canvasHosts) attachCanvas(i)
  else if (map === linkHosts && fresh(i) && !jobs.has(i) && !pendingRenders.has(i)) {
    void renderOverlays(i)
  }
}

// ---------- 文本层 / 文档内链接 ----------

/** 正在建文本层/链接的页：同一页在途时不重复建（两个并发会各清空一次再各自追加） */
const overlayBusy = new Set<number>()

async function renderOverlays(i: number, knownFull?: PageViewport): Promise<void> {
  if (!handle || overlayBusy.has(i)) return
  const seq = loadSeq
  overlayBusy.add(i)
  try {
    const info = await getPage(i)
    if (seq !== loadSeq) return
    const full = knownFull ?? info.page.getViewport({ scale: scale.value })
    await renderText(i, full)
    void renderLinks(i, info, full)
  } catch {
    // 取不到页面信息：文本层与链接只是锦上添花，不影响阅读
  } finally {
    overlayBusy.delete(i)
  }
}

async function renderText(i: number, full: PageViewport): Promise<void> {
  const host = textHosts.get(i)
  if (!host || !lib) return
  const seq = loadSeq
  try {
    const tc = await getText(i)
    if (seq !== loadSeq || textHosts.get(i) !== host) return
    host.replaceChildren()
    if (!tc.items.length) return
    await new lib.TextLayer({ textContentSource: tc, container: host, viewport: full }).render()
  } catch {
    // 文本层失败不影响阅读
  }
}

async function renderLinks(i: number, info: PageInfo, full: PageViewport): Promise<void> {
  const host = linkHosts.get(i)
  if (!host) return
  const seq = loadSeq
  const annos = (await info.page.getAnnotations({ intent: 'display' }).catch(() => [])) as Array<
    Record<string, unknown>
  >
  if (seq !== loadSeq || linkHosts.get(i) !== host) return
  const crop = cropOf(i)
  const offX = crop ? crop.x * full.width : 0
  const offY = crop ? crop.y * full.height : 0
  const frag = document.createDocumentFragment()
  for (const a of annos) {
    // 只处理文档内跳转；外部链接保持不动作（与内置阅读器现状一致）
    if (a.subtype !== 'Link' || a.dest == null || !Array.isArray(a.rect)) continue
    const rect = a.rect as number[]
    const [x1, y1] = full.convertToViewportPoint(rect[0], rect[1])
    const [x2, y2] = full.convertToViewportPoint(rect[2], rect[3])
    const w = Math.abs(x2 - x1)
    const h = Math.abs(y2 - y1)
    if (w < 2 || h < 2) continue
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.className = 'pdfv-link'
    btn.title = '跳转到链接位置'
    btn.style.left = `${Math.min(x1, x2) - offX}px`
    btn.style.top = `${Math.min(y1, y2) - offY}px`
    btn.style.width = `${w}px`
    btn.style.height = `${h}px`
    btn.addEventListener('click', (ev) => {
      ev.stopPropagation()
      void followDest(a.dest)
    })
    frag.append(btn)
  }
  host.replaceChildren(frag)
}

async function followDest(dest: unknown): Promise<void> {
  const doc = handle?.doc
  if (!doc) return
  const d = typeof dest === 'string' ? await doc.getDestination(dest).catch(() => null) : dest
  const ref = Array.isArray(d) ? d[0] : null
  if (!ref || typeof ref !== 'object') return
  const idx = await doc.getPageIndex(ref as RefProxy).catch(() => -1)
  if (idx >= 0) goToPage(idx + 1)
}

// ---------- 「疑似未显示」检测 ----------

/** 比一段连续像素是不是同一种颜色（容差 2，忽略压缩噪声） */
function sameColor(d: Uint8ClampedArray, stride: number): boolean {
  const r = d[0]
  const g = d[1]
  const b = d[2]
  for (let i = stride; i + 2 < d.length; i += stride) {
    if (Math.abs(d[i] - r) > 2 || Math.abs(d[i + 1] - g) > 2 || Math.abs(d[i + 2] - b) > 2) return false
  }
  return true
}

/**
 * 整张画布是不是纯色。
 * 直接读原画布的像素，不先缩图再读：实测在部分图形状态下，把大画布缩小画到很小的画布上
 * 会读回错的内容（有内容的页被判成全白）。先抽几十行几十列快速看，像纯色再整幅读一遍确认。
 */
function isUniform(canvas: HTMLCanvasElement): boolean {
  const w = canvas.width
  const h = canvas.height
  if (!w || !h) return true
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return false
  const rowGap = Math.max(1, Math.floor(h / 32))
  const colGap = Math.max(1, Math.floor(w / 32))
  for (let y = 0; y < h; y += rowGap) {
    if (!sameColor(ctx.getImageData(0, y, w, 1).data, 16)) return false
  }
  for (let x = 0; x < w; x += colGap) {
    if (!sameColor(ctx.getImageData(x, 0, 1, h).data, 16)) return false
  }
  // 超大画布不整幅读（一次就是几十 MB 的拷贝），抽过的行列已经够判断
  if (w * h > 4_000_000) return true
  return sameColor(ctx.getImageData(0, 0, w, h).data, 4)
}

const IMAGE_OPS = [
  'paintImageXObject',
  'paintInlineImageXObject',
  'paintImageMaskXObject',
  'paintImageXObjectGroup',
  'paintImageMaskXObjectGroup',
  'paintInlineImageXObjectGroup',
  'paintImageXObjectRepeat',
  'paintImageMaskXObjectRepeat'
]
const TEXT_OPS = ['showText', 'showSpacedText', 'nextLineShowText', 'nextLineSetSpacingShowText']

/**
 * 页面明明有内容（图像，或绘制文字的操作）却渲染成纯色 → 提示一次。
 * 典型场景：图像解码失败整页空白；字体引用损坏时文字既不显示也提取不到，页面静默变白。
 * 不自动切换：本来就空白的扫描页也会命中这个特征。
 * 只对「渲染结果是纯色」的页做，正常页面不花这份开销。
 */
async function checkBlank(i: number, info: PageInfo, canvas: HTMLCanvasElement): Promise<void> {
  if (hintDismissed || blankHintPage.value >= 0 || !lib) return
  if (!isUniform(canvas)) return
  const seq = loadSeq
  try {
    const ops = await info.page.getOperatorList()
    if (seq !== loadSeq) return
    const O = lib.OPS as unknown as Record<string, number>
    const contentOps = new Set(
      [...IMAGE_OPS, ...TEXT_OPS].map((k) => O[k]).filter((v) => typeof v === 'number')
    )
    if (!ops.fnArray.some((fn) => contentOps.has(fn))) return
    const tc = await getText(i)
    if (seq !== loadSeq) return
    if (tc.items.some((it) => (it as { str?: string }).str?.trim())) return
    // 多页同时在检测时提示只挂一处：优先挂在正在看的那一页上
    if (blankHintPage.value < 0 || i === curPage.value) blankHintPage.value = i
  } catch {
    // 探测失败就当正常
  }
}

function dismissBlankHint(): void {
  hintDismissed = true
  blankHintPage.value = -1
}

// ---------- 输入 ----------

function onWheel(e: WheelEvent): void {
  if (!(e.ctrlKey || e.metaKey)) return
  e.preventDefault()
  const el = rootEl.value
  if (!el || status.value !== 'ready') return
  const rect = el.getBoundingClientRect()
  zoomAnchor = { x: e.clientX - rect.left, y: e.clientY - rect.top }
  // 适应宽度/页面下从「当前实际显示的比例」起算：zoomByWheel 对非固定比例按 100% 起算，
  // 照它算的话适应宽度 148% 时放大一下反而缩到 135%
  const base: PdfZoom = props.zoom.type === 'scale' ? props.zoom : { type: 'scale', value: scale.value }
  emit('update:zoom', zoomByWheel(base, e.deltaY))
}

/** 只在焦点落在本阅读区内时生效（挂在滚动容器上，不与全局快捷键冲突） */
function onKeydown(e: KeyboardEvent): void {
  if (e.ctrlKey || e.metaKey || e.altKey) return
  const el = rootEl.value
  if (!el || status.value !== 'ready') return
  const line = Math.max(40, el.clientHeight * 0.12)
  const pageStep = Math.max(line, el.clientHeight - PAGE_PAD_Y * 2)
  let handled = true
  switch (e.key) {
    case 'ArrowDown':
      el.scrollBy({ top: line })
      break
    case 'ArrowUp':
      el.scrollBy({ top: -line })
      break
    case 'PageDown':
      el.scrollBy({ top: pageStep })
      break
    case 'PageUp':
      el.scrollBy({ top: -pageStep })
      break
    case ' ':
      el.scrollBy({ top: e.shiftKey ? -pageStep : pageStep })
      break
    case 'Home':
      el.scrollTo({ top: 0 })
      break
    case 'End':
      el.scrollTo({ top: contentHeight.value })
      break
    case 'ArrowRight':
      goToPage(curPage.value + 2)
      break
    case 'ArrowLeft':
      goToPage(curPage.value)
      break
    default:
      handled = false
  }
  if (handled) e.preventDefault()
}

// ---------- 裁边开关 ----------

async function onTrimToggle(): Promise<void> {
  if (status.value !== 'ready') return
  const seq = loadSeq
  const keep = cropCache.get(curPage.value) ?? null
  cropCache.clear()
  if (props.trim) {
    // 以当前页为基准定出临时裁法（当前页探过就直接用）
    const box = keep !== undefined ? keep : await probeCrop(curPage.value).catch(() => null)
    if (seq !== loadSeq || !props.trim) return
    if (keep !== undefined) cropCache.set(curPage.value, keep)
    provisionalCrop = box
  } else {
    provisionalCrop = null
  }
  for (let i = 0; i < pages.value.length; i += 1) applySize(i)
  layout(true)
  // 页高变了，屏内是哪几页也跟着变：等滚动位置落下之后重算挂载范围（其中会重排与逐页探测）
  void nextTick(updateMount)
}

// ---------- 清理 ----------

function resetEngine(): void {
  for (const task of jobs.values()) task.cancel()
  jobs.clear()
  pageLocks.clear()
  pendingRenders.clear()
  pageCache.clear()
  textCache.clear()
  cropCache.clear()
  baseSizes.length = 0
  units.length = 0
  provisionalCrop = null
  for (const i of [...canvasCache.keys()]) dropCanvas(i)
  canvasHosts.clear()
  textHosts.clear()
  linkHosts.clear()
  overlayBusy.clear()
  failedPages.clear()
  failedReason.clear()
  readyPages.clear()
  blankHintPage.value = -1
  hintDismissed = false
  pages.value = []
  boxes.value = []
  contentHeight.value = 0
  curPage.value = 0
  mountFirst.value = 0
  mountLast.value = -1
  pendingScroll = null
  zoomAnchor = null
}

function releaseHandle(): void {
  const h = handle
  handle = null
  h?.release()
}

// ---------- 生命周期 ----------

onMounted(() => {
  ro = new ResizeObserver(() => {
    const el = rootEl.value
    if (!el || status.value !== 'ready') return
    const w = el.clientWidth
    const h = el.clientHeight
    if (w === viewW.value && h === viewH.value) return
    viewW.value = w
    viewH.value = h
    // 适应宽度/整页时跟着容器走；固定比例只重新计算居中与可视区间
    layout(true)
    updateMount()
  })
  if (rootEl.value) ro.observe(rootEl.value)
  void open()
})

watch(
  () => props.zoom,
  () => {
    if (status.value !== 'ready') return
    layout(true)
    // 缩放后屏内是哪几页变了：在文档顶部缩小时滚动位置被钳在 0 不动，不会有 scroll 事件，
    // 新进入视口的页面就一直是白纸——等上面的滚动位置落下之后主动重算一次挂载范围
    void nextTick(updateMount)
    scheduleRerenderSoon()
  }
)

watch(
  () => props.trim,
  () => {
    void onTrimToggle()
  }
)

watch(
  () => props.docId,
  () => {
    releaseHandle()
    void open()
  }
)

onBeforeUnmount(() => {
  loadSeq += 1
  if (scrollRaf) cancelAnimationFrame(scrollRaf)
  clearTimeout(rerenderTimer)
  ro?.disconnect()
  ro = null
  resetEngine()
  releaseHandle()
})

defineExpose({ goToPage })

// ---------- 模板辅助 ----------

function pageStyle(box: PageBox, i: number): Record<string, string> {
  return {
    top: `${box.top}px`,
    left: `${(contentWidth.value - box.width) / 2}px`,
    width: `${box.width}px`,
    height: `${box.height}px`,
    '--scale-factor': String(scale.value),
    '--user-unit': String(units[i] ?? 1)
  }
}

/** 文本层按整页坐标定位；裁边时把整页容器向外偏移，让纸张区域的左上角对齐页面槽的原点 */
function textStyle(i: number): Record<string, string> {
  const crop = cropOf(i)
  const shown = pages.value[i]
  if (!crop || !shown) return {}
  return {
    left: `${(-crop.x * shown.width * scale.value) / crop.width}px`,
    top: `${(-crop.y * shown.height * scale.value) / crop.height}px`,
    right: 'auto',
    bottom: 'auto'
  }
}
</script>

<template>
  <div
    ref="rootEl"
    class="pdfv"
    role="region"
    aria-label="PDF 阅读区"
    tabindex="0"
    :data-pdf-state="status"
    :data-pdf-page="curPage + 1"
    :data-pdf-pages="pages.length"
    :data-pdf-scale="scale.toFixed(4)"
    @scroll="onScroll"
    @wheel="onWheel"
    @keydown="onKeydown"
  >
    <div
      v-if="status === 'ready'"
      class="pdfv-content"
      :style="{ width: contentWidth + 'px', height: contentHeight + 'px' }"
    >
      <div
        v-for="(box, i) in boxes"
        :key="i"
        class="pdfv-page"
        :class="{ cur: i === curPage }"
        :data-page="i + 1"
        :style="pageStyle(box, i)"
      >
        <template v-if="i >= mountFirst && i <= mountLast">
          <div class="pdfv-canvas-host" :ref="(el) => setHost(canvasHosts, i, el)"></div>
          <div class="pdfv-text" :style="textStyle(i)" :ref="(el) => setHost(textHosts, i, el)"></div>
          <div class="pdfv-links" :ref="(el) => setHost(linkHosts, i, el)"></div>
          <div v-if="!readyPages.has(i) && !failedPages.has(i)" class="pdfv-blank"></div>
          <div v-if="failedPages.has(i)" class="pdfv-overlay" :title="failedReason.get(i)">
            <span>这一页未能显示</span>
            <button type="button" class="pdfv-overlay-btn" @click="emit('fallback', 'render', '页面渲染失败')">
              改用系统阅读器
            </button>
          </div>
          <div v-else-if="blankHintPage === i" class="pdfv-overlay">
            <span>这一页是空白的，或未能正确显示</span>
            <button type="button" class="pdfv-overlay-btn" @click="emit('fallback', 'render', '页面疑似未显示')">
              改用系统阅读器
            </button>
            <button type="button" class="pdfv-overlay-btn" @click="dismissBlankHint">继续阅读</button>
          </div>
        </template>
      </div>
    </div>
    <div v-else class="pdfv-loading">
      <span>正在加载 PDF…</span>
      <span v-if="loadPercent !== null" class="pdfv-loading-pct">{{ Math.round(loadPercent * 100) }}%</span>
    </div>
  </div>
</template>

<style scoped>
/* 阅读区：底色跟随主题（替代内置阅读器不可改的固定底色） */
.pdfv {
  position: relative;
  height: 100%;
  overflow: auto;
  outline: none;
  background: var(--lb-bg);
  overscroll-behavior: contain;
  /* 滚动条位置始终预留（轨道透明，看不出来）：否则「适应宽度」的缩放会随滚动条
     出现/消失来回变——刚就绪时按较宽的容器开画，滚动条一出就得整屏重画 */
  scrollbar-gutter: stable;
}

.pdfv-content {
  position: relative;
  margin: 0 auto;
}

/* 页面槽：白纸 + 细边框 + 轻阴影；overflow hidden 让裁边时的文本层偏移不外溢 */
.pdfv-page {
  position: absolute;
  box-sizing: border-box;
  border: 1px solid var(--lb-border);
  background: #fff;
  box-shadow: var(--lb-shadow-1);
  overflow: hidden;
  /* 文本层靠这两个变量换算字号与位置（行内样式逐页写入） */
  --scale-factor: 1;
  --user-unit: 1;
}

.pdfv-canvas-host {
  position: absolute;
  inset: 0;
}

.pdfv-canvas-host :deep(canvas) {
  position: absolute;
  top: 0;
  left: 0;
  display: block;
  transform-origin: 0 0;
}

/*
 * 文本层：文字透明，只用于选中与复制。
 * pdfjs 只往元素上写 --font-height / --scale-x / --rotate / --min-font-size 这些变量，
 * 字号与变换的换算规则必须由宿主页面提供（下面几条），缺了文字就会错位或不可见。
 */
.pdfv-text {
  position: absolute;
  inset: 0;
  overflow: hidden;
  z-index: 1;
  line-height: 1;
  letter-spacing: normal;
  word-spacing: normal;
  text-align: initial;
  text-size-adjust: none;
  -webkit-text-size-adjust: none;
  forced-color-adjust: none;
  transform-origin: 0 0;
  caret-color: var(--lb-text);
  --min-font-size: 1;
  --total-scale-factor: calc(var(--scale-factor) * var(--user-unit));
  --scale-round-x: 1px;
  --scale-round-y: 1px;
  --text-scale-factor: calc(var(--total-scale-factor) * var(--min-font-size));
  --min-font-size-inv: calc(1 / var(--min-font-size));
}

.pdfv-text :deep(span),
.pdfv-text :deep(br) {
  position: absolute;
  white-space: pre;
  color: transparent;
  cursor: text;
  transform-origin: 0% 0%;
  -webkit-user-select: text;
  user-select: text;
}

.pdfv-text :deep(span:not(.markedContent)) {
  --font-height: 0;
  font-size: calc(var(--text-scale-factor) * var(--font-height));
  transform: rotate(var(--rotate, 0deg)) scaleX(var(--scale-x, 1)) scale(var(--min-font-size-inv));
}

.pdfv-text :deep(.markedContent) {
  display: contents;
}

.pdfv-text :deep(::selection) {
  background: var(--lb-accent-selection);
  color: transparent;
}

.pdfv-text :deep(br::selection) {
  background: transparent;
}

/* 文档内跳转链接的热区。容器整页铺开且压在文本层之上，自身必须不吃鼠标事件——
   否则按下与松开都落在这个空容器里，文字永远划选不到；只有链接热区本身可点 */
.pdfv-links {
  position: absolute;
  inset: 0;
  z-index: 2;
  pointer-events: none;
}

.pdfv-links :deep(.pdfv-link) {
  position: absolute;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  pointer-events: auto;
}

.pdfv-links :deep(.pdfv-link:hover) {
  background: var(--lb-hit);
  border-radius: 2px;
}

/* 画布画好之前的白纸占位（页面底色固定是白纸，不随主题） */
.pdfv-blank {
  position: absolute;
  inset: 0;
  background: #fff;
}

.pdfv-overlay {
  position: absolute;
  left: 50%;
  top: 50%;
  z-index: 3;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  max-width: 80%;
  padding: 10px 14px;
  border: 1px solid var(--lb-border-strong);
  border-radius: var(--lb-radius-s);
  background: var(--lb-panel);
  box-shadow: var(--lb-shadow-2);
  color: var(--lb-text);
  font-size: 12px;
  text-align: center;
  transform: translate(-50%, -50%);
}

.pdfv-overlay-btn {
  height: 26px;
  padding: 0 10px;
  border: 1px solid var(--lb-border-strong);
  border-radius: var(--lb-radius-xs);
  background: var(--lb-panel);
  color: var(--lb-text);
  font-size: 12px;
  cursor: pointer;
}

.pdfv-overlay-btn:hover {
  border-color: var(--lb-accent-2);
  color: var(--lb-accent);
}

.pdfv-loading {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  color: var(--lb-muted);
  font-size: 13px;
}

.pdfv-loading-pct {
  font-variant-numeric: tabular-nums;
}
</style>
