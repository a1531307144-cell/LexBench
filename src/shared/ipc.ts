// IPC 契约类型：三进程共用的判别联合与结果类型
// 通道命名规则「域:动作」（myresume 模式）；自测专用通道带 __test 前缀且仅开发模式注册

import type { AiProtocol, AiTask } from './types'

export type UpdateStatus =
  | { type: 'checking' }
  | { type: 'available'; version: string }
  | { type: 'not-available'; manual: boolean }
  | { type: 'downloading'; percent: number }
  | { type: 'downloaded'; version: string }
  | { type: 'error'; manual: boolean }
  /** 开发版不检查更新（手动检查时回这条，便于开发窗口验证交互） */
  | { type: 'dev-mode' }

export interface UpdateCheckInfo {
  /** 上次自动检查更新是否失败（失败时「关于」里提示是网络问题，避免误以为没有新版） */
  lastAutoCheckFailed: boolean
}

// ---------- 资料库（阶段1） ----------

export interface PickFilesResult {
  canceled: boolean
  /** 仅扩展名白名单内的文件路径 */
  paths: string[]
}

// ---------- 阅读模式（阶段2.5） ----------

export interface BookNoteInput {
  contentMd: string
  /** 跨段划选的原文（段落间以 \n 相接） */
  quote: string
  /** 起止锚点：起段 seq + 段内偏移（含）、止段 seq + 段内偏移（不含） */
  startPara: number
  startOffset: number
  endPara: number
  endOffset: number
}

/**
 * PDF 引擎的运行时资源（取自安装包内的 pdfjs-dist）：
 * cmap=字体映射表（未嵌入字体的中文 PDF 取字要用）/ font=标准字体 / wasm=图像解码器
 * （CCITT、JBIG2、JPEG2000 编码的扫描页缺了它就是整页空白）。
 * 渲染层页面在打包版是 file://，worker 与页面都读不了本地文件，所以由主进程读出转交。
 */
export type PdfAssetKind = 'cmap' | 'font' | 'wasm'

// ---------- 数据包（阶段3 v0.5.0：设备间迁移 + 本地备份） ----------

export interface BackupImportOutcome {
  canceled: boolean
  /** 暂存写入完成、需重启软件生效 */
  needsRestart: boolean
}

// ---------- AI 研究助手（v0.7.0） ----------

/** 保存模型档案：id 缺省=新建；apiKey 留空=保留原值 */
export interface AiProfilePatch {
  id?: number
  name: string
  baseUrl: string
  model: string
  protocol?: AiProtocol
  apiKey?: string
}

/**
 * 测试连接用的表单快照：可传未保存的值；缺省字段回落到已存档案。
 * 主进程与预加载共用同一份契约，避免两边各写一遍并慢慢漂移。
 */
export interface AiProbePayload {
  id?: number
  baseUrl?: string
  model?: string
  protocol?: AiProtocol
  apiKey?: string
}

/** 发起一次 AI 任务；taskId 用于并行任务互不串台 */
export interface AiRunRequest {
  taskId: string
  task: AiTask
  articleId?: number
  question?: string
  /** 指定档案（缺省用当前启用档案） */
  profileId?: number
}

/** 流式进度：delta 为增量文本；done 时携带归档后的消息 id */
export interface AiProgress {
  taskId: string
  delta: string
  done: boolean
  error?: string
  messageId?: number
}

// ---------- 检索（阶段1） ----------

// SearchOutcome / SearchHit / SearchMode 见 types.ts
