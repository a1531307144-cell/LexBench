// 表面材质层（与配色主题正交的第二个外观维度）：
// - standard：常规不透明表面（默认）；
// - glass：通透材质——模糊 + 饱和度提升 + 亮度微调，色相永远派生自当前配色主题
//   （color-mix 从 --lb-* 实时取色，换肤即时跟随，无需重新计算）。
// 玻璃只作用于 chrome 与浮层表面（顶栏/竖排/侧滑面板/对话框/菜单弹层），
// 正文表面保持不透明保可读性——表面选择清单见 styles/glass.css。
// 缓存（localStorage 免闪启动 + storage 事件跨窗同步）与持久化（settings 表）
// 机制与 useTheme 完全同构；模糊密度可由用户在主题对话框内动态调节。

import { ref } from 'vue'

export const MATERIAL_STORAGE_KEY = 'lexbench:material'
export const GLASS_BLUR_STORAGE_KEY = 'lexbench:glass-blur'
export const MATERIAL_SETTING_KEY = 'ui:material'
export const GLASS_BLUR_SETTING_KEY = 'ui:glass-blur'

export type MaterialMode = 'standard' | 'glass'

const DENSITY_MIN = 0
const DENSITY_MAX = 100
const DENSITY_DEFAULT = 55

function readCacheMode(): MaterialMode {
  try {
    const v = localStorage.getItem(MATERIAL_STORAGE_KEY)
    return v === 'glass' ? 'glass' : 'standard'
  } catch {
    return 'standard'
  }
}

function readCacheDensity(): number {
  try {
    const raw = localStorage.getItem(GLASS_BLUR_STORAGE_KEY)
    // 注意 Number(null) === 0：未写过缓存时必须走默认值，不能把 null 当 0
    if (raw === null) return DENSITY_DEFAULT
    const v = Number(raw)
    return Number.isFinite(v) ? Math.min(DENSITY_MAX, Math.max(DENSITY_MIN, v)) : DENSITY_DEFAULT
  } catch {
    return DENSITY_DEFAULT
  }
}

/** 当前材质（响应式，供主题对话框分段控件高亮） */
export const materialMode = ref<MaterialMode>(readCacheMode())
/** 玻璃密度 0–100（响应式；密度映射模糊半径与染色保留度） */
export const glassDensity = ref<number>(readCacheDensity())

/** 密度 → 模糊半径 px（2–34）：低档=轻纱，高档=重雾 */
export function densityToBlur(d: number): number {
  const c = Math.min(DENSITY_MAX, Math.max(DENSITY_MIN, d))
  return Math.round(2 + (c / 100) * 32)
}

/** 密度 → 表面染色保留度（42%–78%）：越高越接近原色、越低越通透 */
function densityToTint(d: number): number {
  const c = Math.min(DENSITY_MAX, Math.max(DENSITY_MIN, d))
  return Math.round(42 + (c / 100) * 36)
}

/** 把材质写到 <html data-material> 并派生玻璃变量（引用主题令牌，换肤自动跟随） */
function applyMaterialNow(): void {
  const root = document.documentElement
  if (materialMode.value !== 'glass') {
    root.dataset.material = 'standard'
    return
  }
  root.dataset.material = 'glass'
  const blur = densityToBlur(glassDensity.value)
  const tint = densityToTint(glassDensity.value)
  // 饱和度提升是通透材质的关键观感（透出的内容更鲜亮）；亮度微调避免玻璃发灰
  root.style.setProperty('--lb-glass-filter', `blur(${blur}px) saturate(1.8) brightness(1.04)`)
  for (const name of ['--lb-bg', '--lb-panel', '--lb-panel-2', '--lb-chrome', '--lb-chip', '--lb-hover']) {
    root.style.setProperty(`${name}-glass`, `color-mix(in srgb, var(${name}) ${tint}%, transparent)`)
  }
}

let materialRaf: number | undefined

/**
 * 调度版：一帧内合并多次变更。滑杆高频拖动时每次都全量重写根级变量，
 * 会让所有玻璃表面同步重算 backdrop-filter（大表面高密度可掉帧），rAF 合帧兜住。
 */
export function applyMaterial(): void {
  if (materialRaf !== undefined) return
  materialRaf = requestAnimationFrame(() => {
    materialRaf = undefined
    applyMaterialNow()
  })
}

/** 启动同步上材质（main.ts 在 mount 前调用）：必须同步生效，不走 rAF */
export function bootstrapMaterial(): void {
  applyMaterialNow()
}

/** 持久化防抖：滑杆拖动时 applyMaterial 每帧生效，settings 写入合并到最后一次 */
let densityPersistTimer: ReturnType<typeof setTimeout> | undefined
let modePersistTimer: ReturnType<typeof setTimeout> | undefined

function persist(key: string, value: string, storageKey: string, timerKey: 'mode' | 'density'): void {
  try {
    localStorage.setItem(storageKey, value)
  } catch {
    /* 缓存写不进去不影响本次使用 */
  }
  const timer = timerKey === 'mode' ? modePersistTimer : densityPersistTimer
  if (timer) clearTimeout(timer)
  const next = setTimeout(() => {
    void window.lexbench?.settings.set(key, value).catch(() => {})
    if (timerKey === 'mode') modePersistTimer = undefined
    else densityPersistTimer = undefined
  }, 350)
  if (timerKey === 'mode') modePersistTimer = next
  else densityPersistTimer = next
}

/** 用户切材质：立即生效并写入缓存 + 设置 */
export function setMaterial(mode: MaterialMode): void {
  if (materialMode.value === mode) return
  materialMode.value = mode
  applyMaterial()
  persist(MATERIAL_SETTING_KEY, mode, MATERIAL_STORAGE_KEY, 'mode')
}

/** 用户调玻璃密度（滑杆实时预览）：立即生效，设置写入防抖 */
export function setGlassDensity(d: number): void {
  const v = Math.min(DENSITY_MAX, Math.max(DENSITY_MIN, Math.round(d)))
  if (v === glassDensity.value) return
  glassDensity.value = v
  applyMaterial()
  persist(GLASS_BLUR_SETTING_KEY, String(v), GLASS_BLUR_STORAGE_KEY, 'density')
}

/** 与设置表对齐（数据包恢复/换机后设置可能比缓存新） */
export async function syncMaterialFromSettings(): Promise<void> {
  try {
    const [mode, density] = await Promise.all([
      window.lexbench.settings.get(MATERIAL_SETTING_KEY),
      window.lexbench.settings.get(GLASS_BLUR_SETTING_KEY)
    ])
    let changed = false
    if (mode === 'glass' || mode === 'standard') {
      if (mode !== materialMode.value) {
        materialMode.value = mode
        changed = true
      }
      try {
        localStorage.setItem(MATERIAL_STORAGE_KEY, mode)
      } catch {
        /* ignore */
      }
    } else {
      // 首次运行：把当前缓存写进设置（含密度），保证之后导出数据包时带上
      void window.lexbench.settings.set(MATERIAL_SETTING_KEY, materialMode.value).catch(() => {})
      void window.lexbench.settings.set(GLASS_BLUR_SETTING_KEY, String(glassDensity.value)).catch(() => {})
    }
    const n = Number(density)
    if (density !== null && Number.isFinite(n)) {
      const v = Math.min(DENSITY_MAX, Math.max(DENSITY_MIN, Math.round(n)))
      if (v !== glassDensity.value) {
        glassDensity.value = v
        changed = true
      }
      try {
        localStorage.setItem(GLASS_BLUR_STORAGE_KEY, String(v))
      } catch {
        /* ignore */
      }
    }
    if (changed) applyMaterial()
  } catch {
    /* 设置不可读时沿用缓存 */
  }
}

/** 另一窗口换材质/调密度时同步（同一分区 localStorage 的 storage 事件） */
export function watchMaterialAcrossWindows(): () => void {
  const onStorage = (e: StorageEvent): void => {
    if (e.key === MATERIAL_STORAGE_KEY) {
      const mode: MaterialMode = e.newValue === 'glass' ? 'glass' : 'standard'
      if (mode !== materialMode.value) {
        materialMode.value = mode
        applyMaterial()
      }
    } else if (e.key === GLASS_BLUR_STORAGE_KEY) {
      // Number(null) === 0：另一窗口 clear() 时 newValue 为 null，不能当 0 吞掉密度
      if (e.newValue === null) return
      const n = Number(e.newValue)
      if (Number.isFinite(n) && n !== glassDensity.value) {
        glassDensity.value = Math.min(DENSITY_MAX, Math.max(DENSITY_MIN, n))
        applyMaterial()
      }
    }
  }
  window.addEventListener('storage', onStorage)
  return () => window.removeEventListener('storage', onStorage)
}
