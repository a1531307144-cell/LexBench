// 自研 PDF 引擎的运行时装配：按需加载 pdfjs、共享 worker、经 IPC 取资源、按文档共享解析结果。
// 放在独立模块（不是 <script setup> 顶层）才能跨组件实例共享——
// 平行视图里多窗同开一本 PDF 时只解析一次，窗口关闭再打开也不必重新解析。
//
// 为什么要绕开 pdfjs 默认的加载方式：打包后渲染层页面是 file://，
// ① worker 按地址加载会过不了 pdfjs 自己的同源检查，退化成主线程「假 worker」（卡顿）；
// ② 字体映射表 / 标准字体 / wasm 解码器只认 http(s)，file:// 下会退回主线程 XHR 然后被同源策略拦掉
//    ——CCITT 编码的黑白扫描页缺了 wasm 解码器就是整页空白（这正是早先自研渲染被弃用的原因）。
// 所以：worker 用内联源码建成 blob 模块 worker；二进制资源一律由主进程从包内读出转交。
import type { PdfAssetKind } from '@shared/ipc'
import type {
  OnProgressParameters,
  PDFDocumentLoadingTask,
  PDFDocumentProxy
} from 'pdfjs-dist'

type PdfJs = typeof import('pdfjs-dist')

let libPromise: Promise<PdfJs> | null = null
/** worker 源码（首次加载时留住）：worker 异常退出后重建要用 */
let workerSource = ''
/** 整个窗口共用一个 worker（pdfjs 支持多份文档共用同一 worker） */
let worker: Worker | null = null
let workerBroken = false

function createWorker(source: string): Worker {
  const url = URL.createObjectURL(new Blob([source], { type: 'text/javascript' }))
  const w = new Worker(url, { type: 'module' })
  // worker 一旦启动（或有任何消息往来）源码就已读完，地址可以回收
  const release = (): void => URL.revokeObjectURL(url)
  w.addEventListener('message', release, { once: true })
  w.addEventListener(
    'error',
    () => {
      release()
      workerBroken = true
    },
    { once: true }
  )
  return w
}

/** 取得 pdfjs 库（首次调用时连同 worker 源码一起懒加载，不拖慢启动） */
export function loadPdfJs(): Promise<PdfJs> {
  if (!libPromise) {
    libPromise = (async () => {
      const [lib, raw] = await Promise.all([
        import('pdfjs-dist'),
        import('pdfjs-dist/build/pdf.worker.min.mjs?raw')
      ])
      workerSource = raw.default
      workerBroken = false
      worker = createWorker(workerSource)
      lib.GlobalWorkerOptions.workerPort = worker
      return lib
    })()
    // 加载失败不缓存：下一次打开 PDF 时重试
    libPromise.catch(() => {
      libPromise = null
    })
  }
  return libPromise
}

/**
 * 可用的共享 worker；上一个异常退出过就重建。
 * worker 的 error 事件也包括运行期未捕获的异常：一次异常不该让本窗口之后打开的每一份 PDF
 * 都报「启动失败」、被固化成兼容模式。新建的 worker 若也起不来，这次打开会等到超时再回退
 */
async function ensureWorker(lib: PdfJs): Promise<Worker | null> {
  if (worker && !workerBroken) return worker
  try {
    workerBroken = false
    worker = createWorker(workerSource)
    lib.GlobalWorkerOptions.workerPort = worker
    return worker
  } catch {
    return null
  }
}

// ---------- 二进制资源：经 IPC 由主进程读包内文件，每个资源只取一次 ----------

const assetCache = new Map<string, Promise<Uint8Array>>()

function fetchAsset(kind: PdfAssetKind, name: string): Promise<Uint8Array> {
  const key = `${kind}/${name}`
  let p = assetCache.get(key)
  if (!p) {
    p = window.lexbench.reading.getPdfAsset(kind, name).then((ab) => new Uint8Array(ab))
    // 失败不缓存，下次再试
    p.catch(() => assetCache.delete(key))
    assetCache.set(key, p)
  }
  return p
}

const KIND_MAP: Record<string, PdfAssetKind | undefined> = {
  cMapUrl: 'cmap',
  standardFontDataUrl: 'font',
  wasmUrl: 'wasm'
}

/**
 * 交给 pdfjs 的 BinaryDataFactory（扩展点）：worker 需要资源时发消息给主线程，
 * 主线程调这里的 fetch 取字节再回传。不经任何网络加载。
 */
class IpcBinaryDataFactory {
  async fetch({ kind, filename }: { kind: string; filename: string }): Promise<Uint8Array> {
    const mapped = KIND_MAP[kind]
    if (!mapped || typeof filename !== 'string') {
      throw new Error(`不支持的 PDF 资源：${kind}/${String(filename)}`)
    }
    return fetchAsset(mapped, filename)
  }
}

// ---------- 文档代理缓存：同一文档多窗共用一份解析（引用计数） ----------

interface DocEntry {
  /** 解析任务；取原件字节的那一小段时间里还没有 */
  task: PDFDocumentLoadingTask | null
  promise: Promise<PDFDocumentProxy>
  refs: number
  grace: ReturnType<typeof setTimeout> | null
}

const docs = new Map<number, DocEntry>()
/** 最后一个窗口关闭后，解析结果再留一会儿：平行视图里切窗/重开同一本不必重新解析 */
const GRACE_MS = 15_000
/**
 * 最近一次销毁解析结果的收尾。pdfjs 的销毁是异步的，进行期间共享 worker 被标成「正在销毁」，
 * 这时发起新的解析会被它同步拒绝——所以新解析先等它落定
 */
let settling: Promise<unknown> = Promise.resolve()

function destroyEntry(docId: number): void {
  const entry = docs.get(docId)
  if (!entry) return
  docs.delete(docId)
  if (entry.grace) clearTimeout(entry.grace)
  const done = entry.task ? entry.task.destroy().catch(() => undefined) : Promise.resolve()
  settling = settling.then(() => done)
}

export interface PdfHandle {
  doc: PDFDocumentProxy
  /** 窗口关闭时调用；引用归零后延迟释放 */
  release: () => void
}

export async function openPdfDocument(
  docId: number,
  blob: Blob,
  onProgress?: (loaded: number, total: number) => void
): Promise<PdfHandle> {
  const lib = await loadPdfJs()
  if (!(await ensureWorker(lib))) throw new Error('PDF 渲染进程启动失败')

  let entry = docs.get(docId)
  if (!entry) {
    // 先占位、再取字节：两个窗格同时打开同一份文档时，后到的等这一份，不会各解析一遍
    // （各解析一遍的话，被覆盖的那份永远没人释放）
    let resolve!: (doc: PDFDocumentProxy) => void
    let reject!: (e: unknown) => void
    const promise = new Promise<PDFDocumentProxy>((res, rej) => {
      resolve = res
      reject = rej
    })
    entry = { task: null, promise, refs: 0, grace: null }
    docs.set(docId, entry)
    // 解析失败：移出缓存，下次打开重新尝试
    promise.catch(() => {
      if (docs.get(docId) === entry) docs.delete(docId)
    })
    try {
      // getDocument 会把缓冲区转交给 worker（主线程侧随即失效），所以每次打开都从 Blob 重新取
      const data = await blob.arrayBuffer()
      await settling
      const task = lib.getDocument({
        data,
        // 只报错误：pdfjs 对非标准文件会打大量警告，这里用不上
        verbosity: 0,
        BinaryDataFactory: IpcBinaryDataFactory,
        // 资源一律经上面的工厂走 IPC，不让 worker 自己去取
        useWorkerFetch: false
      })
      if (docs.get(docId) !== entry) {
        // 取字节期间文档被删掉了：这份解析没人要，当场销毁
        const gone = task.destroy().catch(() => undefined)
        settling = settling.then(() => gone)
        throw new Error('文档已释放')
      }
      entry.task = task
      task.promise.then(resolve, reject)
      if (onProgress) {
        task.onProgress = (p: OnProgressParameters) => onProgress(p.loaded, p.total)
      }
    } catch (e) {
      reject(e)
    }
  }
  const current = entry
  if (current.grace) {
    clearTimeout(current.grace)
    current.grace = null
  }
  current.refs += 1
  let doc: PDFDocumentProxy
  try {
    doc = await current.promise
  } catch (e) {
    current.refs -= 1
    destroyEntry(docId)
    throw e
  }
  let released = false
  return {
    doc,
    release: () => {
      if (released) return
      released = true
      current.refs -= 1
      if (current.refs > 0 || docs.get(docId) !== current) return
      current.grace = setTimeout(() => {
        if (current.refs === 0) destroyEntry(docId)
      }, GRACE_MS)
    }
  }
}

/** 文档被删除：立即释放解析结果（不等宽限期） */
export function dropPdfDocument(docId: number): void {
  destroyEntry(docId)
}
