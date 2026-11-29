// 领域类型：三进程共用（阶段1 v0.3.0 —— 导入/建库/检索/阅读器）
// 与 legacy/backend 的数据库 schema 一一对应，保证未来旧数据迁移无损

export type DocType = 'statute' | 'case' | 'other' | 'book'
export type DocStatus = 'parsed' | 'needs_review'
export type ImportStatus = 'imported' | 'duplicate' | 'failed'

/** 导入时的类型选择：auto = 自动识别（现有启发式），其余为手动指定 */
export type ImportTypeChoice = 'auto' | DocType

export interface DocumentRow {
  id: number
  title: string
  doc_type: DocType
  category: string
  file_hash: string
  original_path: string
  status: DocStatus
  article_count: number
  imported_at: string
  /** 原始扩展名（含点，如 '.pdf'）；决定阅读模式：pdf 书籍=页面模式，其余=文字模式 */
  file_ext: string
  /** 所属分类文件夹（未分类为 null） */
  group_id: number | null
}

/** 删除文档的连带影响（确认框必须如实告知；这些数据会随外键级联删除） */
export interface DeleteImpact {
  /** 该文档条文上的批注数 */
  annotations: number
  /** 该书上的读书笔记数 */
  bookNotes: number
  /** 挂在该文档条文上的 AI 问答数 */
  aiMessages: number
}

/** 用户自建分类文件夹（每个文档类型下各自一套；名称可自定义） */
export interface DocGroupRow {
  id: number
  doc_type: DocType
  name: string
  /** 父文件夹 id（NULL=根层）；迁移 022 起支持嵌套层级 */
  parent_id: number | null
  created_at: string
  /** 该文件夹下文档数（直属，不含子文件夹） */
  doc_count: number
}

/**
 * 分类方案（2026-11-29 用户定：全局统一，文档库/笔记栏共用一个设置）：
 * 'tree'=层级（Finder 进入式，默认）；'flat'=平级（文档库现状两栏）
 */
export type FolderMode = 'tree' | 'flat'

export interface ArticleRow {
  id: number
  document_id: number
  article_label: string
  article_no: number
  branch: string
  /** 分编（编与章之间一层，如「第一分编　通则」；无法典分编的法规为空串） */
  subbranch: string
  chapter: string
  section: string
  content: string
  order_index: number
  /** 星标（轻量临时收集，0/1；笔记库星标入口读取，不进笔记模型） */
  starred?: number
  /** JOIN documents 带出的冗余展示字段 */
  title?: string
  category?: string
  doc_type?: DocType
}

export interface ChunkRow {
  id: number
  document_id: number
  seq: number
  content: string
}

export interface DocumentDetail extends DocumentRow {
  articles: ArticleRow[]
  chunks: ChunkRow[]
}

/** 文档导入：逐文件结果（与 legacy ImportResult 对应） */
export interface ImportResultItem {
  status: ImportStatus
  title: string
  document_id: number
  doc_type: DocType
  article_count: number
  message: string
}

export interface ArticleNeighbors {
  id: number
  label: string
}

export interface ArticleDetail {
  article: ArticleRow
  prev: ArticleNeighbors | null
  next: ArticleNeighbors | null
}

/** 检索结果条目：locate 返回法条全字段；fulltext 返回高亮摘要 */
export interface SearchHit {
  kind: 'article' | 'chunk'
  id: number
  document_id: number
  doc_type: DocType
  title: string
  category: string
  label: string
  snippet?: string
  content?: string
  branch?: string
  subbranch?: string
  chapter?: string
  section?: string
  order_index?: number
}

export type SearchMode = 'auto' | 'locate' | 'fulltext'

export interface SearchOutcome {
  mode: 'none' | 'locate' | 'fulltext'
  query: string
  results: SearchHit[]
  /** 定位先行且为空，本响应来自全文兜底 */
  fallback?: boolean
  /** auto 第三段：非空 hint 零命中后按条号全库救援成功 */
  rescued?: boolean
  /** 零结果是因为查询切不出任何 token（而非有 token 但无命中） */
  emptyReason?: 'no_tokens'
}

// ---------- 研究工作台（阶段2） ----------
// 专题板块已整链路退场（2026-10，数据随迁移 015 删除）；专题类型一并移除，
// 现存导出仅剩读书笔记（export:saveBookNotes）。

export type ExportFormat = 'md' | 'docx'

export interface ExportResult {
  canceled: boolean
  /** 保存成功后的完整路径（canceled 时省略） */
  path?: string
}

// ---------- 法条批注（阅读板块阶段1） ----------

/**
 * 法条批注：锚定到「法条内选区」的永久眉批。
 * 锚点 = article_id + content 内字符起止偏移 + 原文引用（quote 渲染时校验/兜底高亮）。
 */
export interface AnnotationRow {
  id: number
  article_id: number
  quote: string
  start_offset: number
  end_offset: number
  content_md: string
  created_at: string
  updated_at: string
}

// ---------- 笔记库（阶段2） ----------

/**
 * 大纲树节点：嵌套结构整树存 JSON（拍平成行列表是渲染层的事）。
 * 除 text 外全部可选——历史笔记（纯文本树）无需迁移，读出来缺省即是普通正文行。
 */
export interface OutlineNode {
  id: string
  /** 纯文本镜像（检索/导出兜底/导图主题）；富文本时与 html 同步维护 */
  text: string
  children: OutlineNode[]
  /** 折叠态（有子节点才生效） */
  fold?: boolean
  /** 贴图：attachments 目录内文件名（相对引用，随数据包备份）；兼容旧字段，等于 images[0] */
  image?: string
  /** 多图：attachments 目录内文件名列表（旧笔记只有 image 时按单图处理） */
  images?: string[]
  /** 富文本内容（消毒后的行内 HTML）；无格式时省略，节省体积 */
  html?: string
  /** 行下备注（小字，另一条编辑通道） */
  note?: string
  /** 标题级别：1/2/3=小标题 1/2/3；缺省=正文 */
  heading?: 1 | 2 | 3
  /** 任务状态：1=待办，2=已完成；缺省=普通行 */
  task?: 1 | 2
}

/** 笔记行（outlines 表）；tree 为 JSON 字符串，解析后是 OutlineNode[] */
export interface OutlineRow {
  id: number
  title: string
  tree: string
  group_id: number | null
  /** 默认视图：outline=大纲 / map=导图（⇄ 切换后记住） */
  view_mode: string
  /** 导入去重键（源文件内容 sha1；手建笔记为 null） */
  source_key?: string | null
  created_at: string
  updated_at: string
}

/** 导入预检项（解析不落库） */
export interface ImportPreviewItem {
  path: string
  name: string
  title: string
  format: string
  nodeCount: number
  imageCount: number
  /** 同 source_key 的笔记已存在 */
  duplicate: boolean
  /** 预检失败（不支持的格式/解析错误） */
  error?: string
}

/** 导入执行结果项 */
export interface ImportRunItem {
  path: string
  status: 'imported' | 'skipped' | 'replaced' | 'failed'
  noteId?: number
  message?: string
  /** 图片下载失败数（保留原 URL 不阻断） */
  imagesFailed?: number
}

/** 笔记列表项（不含 tree，列表页轻载） */
export interface OutlineListRow {
  id: number
  title: string
  group_id: number | null
  updated_at: string
  /** 搜索命中正文时的上下文摘录（仅带 keyword 查询时返回；命中标题则为 null） */
  snippet?: string | null
}

// ---------- 平行视图（2026-11） ----------

/** 窗口矩形：相对工作区画布归一化（0..1） */
export interface PaneRect {
  x: number
  y: number
  w: number
  h: number
}

/** 平行视图中的一个窗口：一篇笔记窗 + 若干文档窗 */
export interface ParallelPane {
  /** 窗内唯一 id（笔记窗固定为 note） */
  id: string
  kind: 'note' | 'doc'
  /** 文档窗对应的 documents.id（笔记窗没有） */
  docId?: number
  rect: PaneRect
  /** 浮动态的叠放顺序（仅作排序键，不写进 CSS z-index） */
  z: number
  /** 浮动态「常驻置顶」：不随选中态下沉，仍低于当前选中窗 */
  pinned?: boolean
}

/** 平行视图布局（一套存档对应一篇笔记） */
export interface ParallelLayout {
  v: 1
  mode: 'split' | 'float'
  /** 笔记窗宽度占比（0.25..0.7） */
  noteRatio: number
  /** 分屏时每一行的高度占比（长度 = 行数，和为 1） */
  rowRatios: number[]
  /** 分屏时每一行两列之间的宽度占比（长度 = 行数；单列行忽略） */
  colRatios: number[]
  panes: ParallelPane[]
}

/** 平行视图存档行（含完整布局） */
export interface ParallelViewRow {
  id: number
  note_id: number
  name: string
  layout: string
  created_at: string
  updated_at: string
}

/** 平行视图列表项（轻载，不带 layout） */
export interface ParallelViewListRow {
  /** 尚未打开过的笔记没有存档行，id 为 null（列表仍显示，打开时再落默认布局） */
  id: number | null
  note_id: number
  note_title: string
  name: string
  /** 存档更新时间；从未打开过的笔记落在笔记更新时间 */
  updated_at: string
  /** 已摆放的文档窗数量（用于卡片摘要） */
  doc_count: number
}

/** 笔记自定义分类（note_groups；表删后笔记归未分类；支持嵌套：parent_id=NULL 为根层） */
export interface NoteGroupRow {
  id: number
  name: string
  sort_order: number
  /** 父文件夹 id（NULL=根层）；删除父夹时子夹提升到该夹所在层 */
  parent_id: number | null
  /** 该分类下笔记数（列表查询带出，只算直属笔记） */
  note_count: number
}

/** 星标法条列表项（笔记库左列「☆ 星标法条」入口；order_index 供打开阅读直达该条） */
export interface StarredArticleRow {
  article_id: number
  document_id: number
  article_label: string
  doc_title: string
  order_index: number
}

// ---------- 阅读模式（阶段2.5，并入 v0.4.0） ----------

/** 划选批注：起止锚点（起段 seq+偏移 / 止段 seq+偏移），支持跨段划选，渲染时恢复高亮 */
export interface BookNoteRow {
  id: number
  document_id: number
  content_md: string
  quote: string
  start_para: number
  start_offset: number
  end_para: number
  end_offset: number
  created_at: string
  updated_at: string
}

/** 新建批注的输入（quote/偏移由渲染层从选区计算） */
export interface BookNoteInput {
  contentMd: string
  quote: string
  paraIndex: number
  quoteStart: number
  quoteEnd: number
}

/** 阅读进度（settings 表 reading_progress:<docId> 的解析形态） */
export interface ReadingProgress {
  paraIndex: number
  updatedAt: string
}

// ---------- AI 研究助手（v0.7.0） ----------

/** AI 任务：解读本条 / 找案例 / 追问 */
export type AiTask = 'explain' | 'cases' | 'followup'

/** 接口协议：OpenAI 兼容（/chat/completions）或 Anthropic 兼容（/v1/messages） */
export type AiProtocol = 'openai' | 'anthropic'

/** AI 模型档案（界面视图，密钥只回掩码） */
export interface AiProfileRow {
  id: number
  name: string
  base_url: string
  model: string
  protocol: AiProtocol
  /** 1=当前启用 */
  is_active: number
  created_at: string
  /** 掩码后的密钥（未配置为空串） */
  api_key_masked: string
  api_key_set: boolean
}

/** 回答中的引用：articleId 为空表示库内未收录该条文（不可点击） */
export interface AiCitation {
  articleId: number | null
  title: string
  label: string
  citeText: string
}

/** AI 问答归档（通用问答 article_id=NULL 归入全局时间线；带法条的问答按条归档） */
export interface AiMessageRow {
  id: number
  article_id: number | null
  action: AiTask
  question: string
  answer_md: string
  /** JSON 序列化的 AiCitation[] */
  citations: string
  created_at: string
}
