import { app } from 'electron'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'fs'
import { join } from 'path'

/**
 * 数据库层：Electron 内置 node:sqlite（同步 API、单连接全局共享），
 * 语义对齐 legacy 的 sqlite3.connect(check_same_thread=False) + Row factory。
 * - initDb()：打开 userData/lexbench.db，按 PRAGMA user_version 顺序跑迁移
 * - getDb()：取连接（未初始化时自动初始化，调用方无需关心注册时序）
 * - getFilesDir()：userData/files 原件存储目录（自动创建）
 * - getSetting/setSetting：settings 表键值对（UPSERT）
 * 注意：node:sqlite 的 run() 返回 { changes, lastInsertRowid }，两者均可能为
 * bigint——调用方取 lastInsertRowid 时建议 Number() 收窄。
 */

// 以下三段迁移 SQL 与 legacy/backend/app/db/migrations/ 的 001~003 文件**逐字一致**（含注释），
// 不得改写：表结构必须与旧版完全相同，未来才能把旧 Python 版的 data/lexbench.db 直接迁过来。
const MIGRATION_001_INIT = `-- 001_init: M1 基础表 —— documents / articles / chunks / settings + FTS5 索引表
-- (M2 将新增 topics / topic_items / notes；M3 新增 ai_messages)

CREATE TABLE IF NOT EXISTS documents (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    title         TEXT NOT NULL,
    doc_type      TEXT NOT NULL DEFAULT 'other',   -- statute | case | other
    category      TEXT NOT NULL DEFAULT '',        -- 部门法分类，如"民法典"、"劳动法"
    file_hash     TEXT NOT NULL UNIQUE,
    original_path TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL DEFAULT 'parsed',  -- parsed | needs_review
    article_count INTEGER NOT NULL DEFAULT 0,
    imported_at   TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

CREATE TABLE IF NOT EXISTS articles (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id  INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    article_label TEXT NOT NULL,                   -- "第一千零七十七条"
    article_no   INTEGER NOT NULL,                 -- 1077
    branch       TEXT NOT NULL DEFAULT '',         -- 编
    chapter      TEXT NOT NULL DEFAULT '',         -- 章
    section      TEXT NOT NULL DEFAULT '',         -- 节
    content      TEXT NOT NULL,
    order_index  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_articles_doc ON articles(document_id, order_index);
CREATE INDEX IF NOT EXISTS idx_articles_no  ON articles(article_no);

CREATE TABLE IF NOT EXISTS chunks (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    seq         INTEGER NOT NULL,
    content     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(document_id, seq);

CREATE TABLE IF NOT EXISTS settings (
    key   TEXT PRIMARY KEY,
    value TEXT NOT NULL
);

-- 全文索引表：content 列存切词后文本（空格分隔；分词用运行时 Intl.Segmenter，
-- 公式见 @shared/ftsContent——标题/条标/条号/编章节并入；查询侧同实现 + NFKC 归一）
CREATE VIRTUAL TABLE IF NOT EXISTS articles_fts USING fts5(
    article_id UNINDEXED,
    content
);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    chunk_id UNINDEXED,
    content
);
`

const MIGRATION_002_RESEARCH = `-- 002_research: M2 研究工作台 —— topics / topic_items / notes
-- 设计对应：专题收藏（多对多）、Markdown 笔记（可关联法条）

CREATE TABLE IF NOT EXISTS topics (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    name        TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_topics_name ON topics(name);

CREATE TABLE IF NOT EXISTS topic_items (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    topic_id    INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    article_id  INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
    order_index INTEGER NOT NULL,                        -- 收藏顺序，专题浏览/导出按此排序
    added_at    TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    UNIQUE(topic_id, article_id)                         -- 同一专题内不重复收藏
);
CREATE INDEX IF NOT EXISTS idx_topic_items_topic ON topic_items(topic_id, order_index);

CREATE TABLE IF NOT EXISTS notes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    topic_id    INTEGER NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    article_id  INTEGER REFERENCES articles(id) ON DELETE SET NULL,  -- 可空；法条被删时笔记保留、仅解除关联
    content_md  TEXT NOT NULL,
    created_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE INDEX IF NOT EXISTS idx_notes_topic ON notes(topic_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_notes_article ON notes(article_id);
`

const MIGRATION_003_AI = `-- 003_ai: M3 AI 助手 —— ai_messages（按条文/专题分组保存对话历史）
-- 密钥不在此表：ai_base_url / ai_api_key / ai_model 存于 settings 表（本地 data/，不入库）

CREATE TABLE IF NOT EXISTS ai_messages (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    article_id  INTEGER REFERENCES articles(id) ON DELETE CASCADE,
    topic_id    INTEGER REFERENCES topics(id) ON DELETE CASCADE,
    action      TEXT NOT NULL,                     -- explain | cases | followup
    question    TEXT NOT NULL DEFAULT '',
    answer_md   TEXT NOT NULL,
    citations   TEXT NOT NULL DEFAULT '[]',        -- JSON: [{article_id, title, label}]
    created_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    CHECK (article_id IS NOT NULL OR topic_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_ai_messages_article ON ai_messages(article_id, id);
CREATE INDEX IF NOT EXISTS idx_ai_messages_topic ON ai_messages(topic_id, id);
`

const MIGRATION_004_READING = `-- 004_reading: 阅读模式 —— book_notes（划选批注，锚定段落与字符区间）
-- 阅读进度不建表：settings 表存 reading_progress:<docId> JSON（paraIndex + 更新时间）

CREATE TABLE IF NOT EXISTS book_notes (
    id          INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    content_md  TEXT NOT NULL,                   -- 批注（想法）
    quote       TEXT NOT NULL DEFAULT '',        -- 划选的原文（引用）
    para_index  INTEGER NOT NULL DEFAULT -1,     -- 段落序号（= chunks.seq，渲染定位用）
    quote_start INTEGER NOT NULL DEFAULT 0,      -- 段内字符偏移（含）
    quote_end   INTEGER NOT NULL DEFAULT 0,      -- 段内字符偏移（不含）
    created_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE INDEX IF NOT EXISTS idx_book_notes_doc ON book_notes(document_id, para_index);
`

const MIGRATION_005_READING_V2 = `-- 005_reading_v2: 批注锚点升级为「起止锚点」，支持跨段划选
-- v0.4.0 未发布、book_notes 是新表，直接重建（单段三列 → 起止四列）

DROP TABLE IF EXISTS book_notes;

CREATE TABLE IF NOT EXISTS book_notes (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    document_id  INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    content_md   TEXT NOT NULL,                  -- 批注（想法）
    quote        TEXT NOT NULL DEFAULT '',       -- 划选原文（跨段按 \\n 拼接，展示/导出用）
    start_para   INTEGER NOT NULL DEFAULT -1,    -- 起始段落（= chunks.seq）
    start_offset INTEGER NOT NULL DEFAULT 0,     -- 起段内字符偏移（含）
    end_para     INTEGER NOT NULL DEFAULT -1,    -- 结束段落（= chunks.seq）
    end_offset   INTEGER NOT NULL DEFAULT 0,     -- 止段内字符偏移（不含）
    created_at   TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE INDEX IF NOT EXISTS idx_book_notes_doc ON book_notes(document_id, start_para);
`

const MIGRATION_006_FILE_EXT = `-- 006_file_ext: documents 记录原始扩展名（.pdf 的书籍走「页面阅读模式」，其余走文字模式）

ALTER TABLE documents ADD COLUMN file_ext TEXT NOT NULL DEFAULT '';
`

const MIGRATION_007_DOC_GROUPS = `-- 007_doc_groups: 用户自建分类文件夹（每个文档类型下可各自建组）
-- documents.category 保留为组名的冗余副本（导出/兼容用），group_id 为权威关联；
-- 现有 category 文本一次性转成分组并回填，老数据不丢。

CREATE TABLE IF NOT EXISTS doc_groups (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    doc_type   TEXT NOT NULL,
    name       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    UNIQUE(doc_type, name)
);

ALTER TABLE documents ADD COLUMN group_id INTEGER REFERENCES doc_groups(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS idx_documents_group ON documents(group_id);

INSERT OR IGNORE INTO doc_groups(doc_type, name)
    SELECT DISTINCT doc_type, category FROM documents WHERE category <> '';
UPDATE documents SET group_id = (
    SELECT g.id FROM doc_groups g
    WHERE g.doc_type = documents.doc_type AND g.name = documents.category
) WHERE category <> '';
`

const MIGRATION_008_GROUP_ORDER = `-- 008_group_order: 分类文件夹支持拖动排序（sort_order 越小越靠前）

ALTER TABLE doc_groups ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
UPDATE doc_groups SET sort_order = id;
`

const MIGRATION_009_AI_PROFILES = `-- 009_ai_profiles: 多个 AI 模型档案（接口地址 / 模型 / API Key），可切换
-- 密钥只存本机数据库（数据包迁移时会随包带走，属用户自己的凭据）；界面只显示掩码

CREATE TABLE IF NOT EXISTS ai_profiles (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    base_url   TEXT NOT NULL DEFAULT '',
    api_key    TEXT NOT NULL DEFAULT '',
    model      TEXT NOT NULL DEFAULT '',
    is_active  INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
`

const MIGRATION_010_AI_PROTOCOL = `-- 010_ai_protocol: 每个 AI 档案可选接口协议（openai = /chat/completions；anthropic = /v1/messages）

ALTER TABLE ai_profiles ADD COLUMN protocol TEXT NOT NULL DEFAULT 'openai';
`

// 011_ai_protocol_guess：把地址明显指向 Anthropic 入口的档案改判为 anthropic 协议。
// 在只有一种协议时，用户照样会把 …/api/anthropic 填进「接口地址」，结果被按 OpenAI 调用，
// 收到的是「200 + {"code":500,"msg":"404 NOT_FOUND"}」这种看不懂的报错。迁移里一次纠正，
// 用户升级后无需自己去点一下协议开关。
const MIGRATION_011_AI_PROTOCOL_GUESS = `-- 011_ai_protocol_guess

UPDATE ai_profiles SET protocol = 'anthropic'
  WHERE protocol = 'openai' AND lower(base_url) LIKE '%/anthropic%';
`

// 012_backfill_topic_items_from_notes：把「有笔记、但法条没收藏进该专题」的缺口补上。
//
// 在这一版之前，笔记可以挂到一条并未收藏进本专题的法条上（前端在未收藏时会把关联悄悄
// 丢掉，后端则从不校验），于是专题显示成「0 条 · 1 记」——笔记悬在一条列表里不存在的
// 法条上，导出处也只能掉到文末。这里按笔记把缺失的收藏条目按时间顺序补进 topic_items。
// 只增不删：order_index 接在该专题现有最大值之后，用 ROW_NUMBER 保证同批不重号。
const MIGRATION_012_TOPIC_ITEMS_FROM_NOTES = `-- 012_backfill_topic_items_from_notes
--
-- 注意：同一专题里「同一法条可以有多条笔记」（notes 无 (topic_id, article_id) 唯一约束），
-- 而 topic_items 有 UNIQUE(topic_id, article_id)。回填必须先按 (topic_id, article_id) 聚合，
-- 否则一对重复笔记会产出两行相同键，撞唯一索引 → 整个迁移事务回滚 → 旧库永久卡在 011。

INSERT INTO topic_items(topic_id, article_id, order_index, added_at)
SELECT topic_id, article_id,
       base + ROW_NUMBER() OVER (PARTITION BY topic_id ORDER BY first_at, first_id),
       first_at
  FROM (
    SELECT n.topic_id, n.article_id,
           MIN(n.created_at) AS first_at,
           MIN(n.id) AS first_id,
           COALESCE(
             (SELECT MAX(ti.order_index) + 1 FROM topic_items ti WHERE ti.topic_id = n.topic_id),
             0
           ) AS base
      FROM notes n
     WHERE n.article_id IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM topic_items ti WHERE ti.topic_id = n.topic_id AND ti.article_id = n.article_id
       )
     GROUP BY n.topic_id, n.article_id
  );
`

// 013_document_order：文档库支持拖动排序（sort_order 越小越靠前）。
// 回填保持原有观感（此前按 id DESC，即最新导入的在最前）：最新一篇拿 0，越老越大。
// 之后新导入的文档用默认 0，与当前最前的那篇同分，再由 id DESC 决出胜负——仍在最前。
const MIGRATION_013_DOC_ORDER = `-- 013_document_order

ALTER TABLE documents ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0;
UPDATE documents SET sort_order = (SELECT MAX(id) FROM documents) - id;
`

// 014_article_subbranch：法条增加「分编」层级列（编与章之间，如「第一分编　通则」）。
// 民法典/生态环境法典等法典按分编组织，旧版切分不认识该层——标题行被吞进上一条
// 正文、目录丢失该层。列先加（纯 SQL）；存量正文里的分编行还原由启动期
// repairSubbranch.ts 处理（需正则回放，不进迁移——迁移保持纯 SQL 惯例）。
const MIGRATION_014_ARTICLE_SUBBRANCH = `-- 014_article_subbranch

ALTER TABLE articles ADD COLUMN subbranch TEXT NOT NULL DEFAULT '';
`

// 015_annotations_and_topic_drop：法条批注表 + 「专题」板块整链路切除（用户拍板：老数据直接删，不留回滚）。
// - statute_annotations：批注锚定 article_id + 选区偏移（渲染层恢复高亮与 ★）；
// - DROP topic_items / notes / topics：专题及其笔记数据一次性删除（不可逆——发版前须提醒用户备份数据包）；
// - ai_messages 重建：去掉 topic_id（SQLite 在 CHECK 引用列时拒绝 DROP COLUMN，整表重建最干净），
//   专题归档路径随之消亡，按条文归档（article_id）原样保留。
const MIGRATION_015_ANNOTATIONS_TOPIC_DROP = `-- 015_annotations_and_topic_drop

CREATE TABLE IF NOT EXISTS statute_annotations (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    article_id   INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
    quote        TEXT NOT NULL,                   -- 选区原文（校验锚点漂移用）
    start_offset INTEGER NOT NULL,                -- articles.content 内起始字符偏移（含）
    end_offset   INTEGER NOT NULL,                -- 结束偏移（不含）
    content_md   TEXT NOT NULL DEFAULT '',
    created_at   TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    updated_at   TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
CREATE INDEX IF NOT EXISTS idx_annotations_article ON statute_annotations(article_id);

DROP TABLE IF EXISTS topic_items;
DROP TABLE IF EXISTS notes;
DROP TABLE IF EXISTS topics;

CREATE TABLE ai_messages_v2 (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    article_id INTEGER NOT NULL REFERENCES articles(id) ON DELETE CASCADE,
    action     TEXT NOT NULL,                     -- explain | cases | followup
    question   TEXT NOT NULL DEFAULT '',
    answer_md  TEXT NOT NULL,
    citations  TEXT NOT NULL DEFAULT '[]',        -- JSON: [{article_id, title, label, citeText}]
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
INSERT INTO ai_messages_v2(article_id, action, question, answer_md, citations, created_at)
    SELECT article_id, action, question, answer_md, citations, created_at
      FROM ai_messages WHERE article_id IS NOT NULL;
DROP TABLE IF EXISTS ai_messages;
ALTER TABLE ai_messages_v2 RENAME TO ai_messages;
CREATE INDEX IF NOT EXISTS idx_ai_messages_article ON ai_messages(article_id, id);
`

// 016_ai_general_chat：AI 改为全局通用问答（用户 2026-10-17 定位），归档不再强制挂法条——
// article_id 放开为可空（SQLite 放宽 NOT NULL 须整表重建，照 015 的换名手法）；
// 既有按条文的问答原样保留，通用问答以 article_id=NULL 归入同一时间线。
const MIGRATION_016_AI_GENERAL = `-- 016_ai_general_chat

CREATE TABLE ai_messages_v3 (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    article_id INTEGER REFERENCES articles(id) ON DELETE CASCADE,
    action     TEXT NOT NULL,                     -- explain | cases | followup
    question   TEXT NOT NULL DEFAULT '',
    answer_md  TEXT NOT NULL,
    citations  TEXT NOT NULL DEFAULT '[]',        -- JSON: [{article_id, title, label, citeText}]
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);
INSERT INTO ai_messages_v3(id, article_id, action, question, answer_md, citations, created_at)
    SELECT id, article_id, action, question, answer_md, citations, created_at FROM ai_messages;
DROP TABLE ai_messages;
ALTER TABLE ai_messages_v3 RENAME TO ai_messages;
CREATE INDEX IF NOT EXISTS idx_ai_messages_article ON ai_messages(article_id, id);
`

// 017_outlines_star：笔记库（阶段2）——大纲树单表 + 法条星标列。
// - outlines：一篇笔记一行，tree 存整棵嵌套 JSON（节点 {id,text,children,fold?,ref?}），
//   百级节点量级直接整树落库，不拆表；
// - articles.starred：轻量临时收集标记（0/1），不进笔记模型，笔记库侧只做列表入口。
const MIGRATION_017_OUTLINES_STAR = `-- 017_outlines_star

CREATE TABLE IF NOT EXISTS outlines (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    title      TEXT NOT NULL DEFAULT '',
    tree       TEXT NOT NULL DEFAULT '[]',        -- JSON: OutlineNode[]（整树）
    created_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now', 'localtime'))
);

ALTER TABLE articles ADD COLUMN starred INTEGER NOT NULL DEFAULT 0;
`

// 018_note_groups_view_mode：笔记自定义分类 + 笔记级默认视图（大纲/导图）。
// - note_groups：笔记库左列分类文件夹（配方对齐文档库分类：删除归入「未分类」而非连坐）；
// - outlines.group_id：ON DELETE SET NULL——删分类笔记回未分类；
// - outlines.view_mode：记住该笔记上次是大纲还是导图（⇄ 一键切换后重开保持）。
const MIGRATION_018_NOTE_GROUPS = `-- 018_note_groups_view_mode

CREATE TABLE IF NOT EXISTS note_groups (
    id         INTEGER PRIMARY KEY AUTOINCREMENT,
    name       TEXT NOT NULL,
    sort_order INTEGER NOT NULL DEFAULT 0
);

ALTER TABLE outlines ADD COLUMN group_id INTEGER REFERENCES note_groups(id) ON DELETE SET NULL;
ALTER TABLE outlines ADD COLUMN view_mode TEXT NOT NULL DEFAULT 'outline';
`

// 019_outlines_source_key：通用大纲导入器的去重键（阶段3）。
// source_key = 导入源文件的内容摘要（sha1）：同文件重复导入可识别；可空（手建笔记无键）；
// 部分唯一索引只约束非空值（SQLite partial index）。
const MIGRATION_019_SOURCE_KEY = `-- 019_outlines_source_key

ALTER TABLE outlines ADD COLUMN source_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_outlines_source_key ON outlines(source_key) WHERE source_key IS NOT NULL;
`

// 020_note_group_nest：笔记分类支持嵌套（Finder 式文件夹，可逐层深入）。
// - parent_id 自引用（NULL=根层）；渲染层按 parent 组织面包屑与网格；
// - 删除某夹时由 noteGroups:remove 显式把其子夹提升到当前层（parent_id 置 NULL），
//   不做级联删除（避免误删整棵子树）。
const MIGRATION_020_NOTE_GROUP_NEST = `-- 020_note_group_nest

ALTER TABLE note_groups ADD COLUMN parent_id INTEGER REFERENCES note_groups(id);
CREATE INDEX IF NOT EXISTS idx_note_groups_parent ON note_groups(parent_id, sort_order);
`

// 021_parallel_views：平行视图存档（一篇笔记唯一一份布局）。
// - layout 为渲染层布局 JSON（窗口矩形 / 模式 / 比例），主进程写入前做严格校验；
// - note_id 唯一 + ON DELETE CASCADE：删笔记时存档随笔记一起消失；
// - 表结构随 VACUUM INTO 自动进入数据包备份，无需额外导出逻辑。
const MIGRATION_021_PARALLEL_VIEWS = `-- 021_parallel_views

CREATE TABLE IF NOT EXISTS parallel_views (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id INTEGER NOT NULL UNIQUE REFERENCES outlines(id) ON DELETE CASCADE,
  name TEXT NOT NULL DEFAULT '',
  layout TEXT NOT NULL DEFAULT '{"v":1,"mode":"split","noteRatio":0.42,"rowRatios":[],"colRatios":[],"panes":[{"id":"note","kind":"note","rect":{"x":0,"y":0,"w":0.42,"h":1},"z":0}]}',
  created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);
CREATE INDEX IF NOT EXISTS idx_parallel_views_updated ON parallel_views(updated_at);
`

// 022_doc_group_nest：文档分类文件夹支持嵌套层级（与 note_groups 的 parent_id 同一配方）。
// - parent_id 自引用（NULL=根层）；现有行全部视为根层，零数据迁移；
// - UNIQUE(doc_type, name) 保持不变（比笔记侧的同级查重更严格：同类型跨层也不允许重名）；
// - 删除文件夹时子夹由 groups:remove 显式提升到父层，文档照旧归「未分类」；
// - 表结构随 VACUUM INTO 自动进入数据包备份；旧数据包无 parent_id 数据，导入时默认 NULL。
const MIGRATION_022_DOC_GROUP_NEST = `-- 022_doc_group_nest

ALTER TABLE doc_groups ADD COLUMN parent_id INTEGER REFERENCES doc_groups(id);
CREATE INDEX IF NOT EXISTS idx_doc_groups_parent ON doc_groups(parent_id, sort_order);
`

/** version 对应迁移文件名的数字前缀：user_version >= N 表示第 N 个迁移已执行 */
const MIGRATIONS: ReadonlyArray<{ version: number; sql: string }> = [
  { version: 1, sql: MIGRATION_001_INIT },
  { version: 2, sql: MIGRATION_002_RESEARCH },
  { version: 3, sql: MIGRATION_003_AI },
  { version: 4, sql: MIGRATION_004_READING },
  { version: 5, sql: MIGRATION_005_READING_V2 },
  { version: 6, sql: MIGRATION_006_FILE_EXT },
  { version: 7, sql: MIGRATION_007_DOC_GROUPS },
  { version: 8, sql: MIGRATION_008_GROUP_ORDER },
  { version: 9, sql: MIGRATION_009_AI_PROFILES },
  { version: 10, sql: MIGRATION_010_AI_PROTOCOL },
  { version: 11, sql: MIGRATION_011_AI_PROTOCOL_GUESS },
  { version: 12, sql: MIGRATION_012_TOPIC_ITEMS_FROM_NOTES },
  { version: 13, sql: MIGRATION_013_DOC_ORDER },
  { version: 14, sql: MIGRATION_014_ARTICLE_SUBBRANCH },
  { version: 15, sql: MIGRATION_015_ANNOTATIONS_TOPIC_DROP },
  { version: 16, sql: MIGRATION_016_AI_GENERAL },
  { version: 17, sql: MIGRATION_017_OUTLINES_STAR },
  { version: 18, sql: MIGRATION_018_NOTE_GROUPS },
  { version: 19, sql: MIGRATION_019_SOURCE_KEY },
  { version: 20, sql: MIGRATION_020_NOTE_GROUP_NEST },
  { version: 21, sql: MIGRATION_021_PARALLEL_VIEWS },
  { version: 22, sql: MIGRATION_022_DOC_GROUP_NEST }
]

/** 本版本认识的最高 schema 版本：数据包导入时用它挡「来自更新版本」的库 */
export const MAX_MIGRATION_VERSION = MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0

/** 全局唯一连接（单例） */
let db: DatabaseSync | null = null
/** getFilesDir() 的懒缓存路径 */
let filesDir: string | null = null

/**
 * 按 user_version 增量执行迁移（对齐 legacy connection.py 的 init_db 逻辑）。
 * 每个迁移包在事务里执行，schema 与 user_version 同进同退，避免半迁移状态。
 */
function migrate(conn: DatabaseSync): void {
  const row = conn.prepare('PRAGMA user_version').get() as
    | { user_version: number | bigint }
    | undefined
  const current = row ? Number(row.user_version) : 0
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue
    conn.exec('BEGIN')
    try {
      conn.exec(m.sql)
      conn.exec(`PRAGMA user_version = ${m.version}`)
      conn.exec('COMMIT')
    } catch (err) {
      // COMMIT 自身失败时 SQLite 可能已自动回滚，再 ROLLBACK 会抛次生异常并盖掉原始错误
      try {
        conn.exec('ROLLBACK')
      } catch {
        /* 已回滚/无活动事务 */
      }
      throw err
    }
  }
}

/** 初始化数据库连接并跑迁移；幂等，重复调用直接返回 */
export function initDb(): void {
  if (db) return
  const userData = app.getPath('userData')
  mkdirSync(userData, { recursive: true }) // 父目录不存在时自动创建
  const conn = new DatabaseSync(join(userData, 'lexbench.db'))
  conn.exec('PRAGMA foreign_keys = ON')
  try {
    migrate(conn)
  } catch (err) {
    // 迁移失败必须丢弃这个「schema 只跑了一半」的连接：否则进程会继续用它服务，
    // 后续每条查询都报 no such column，且 initDb() 因 if (db) 变成空操作再也修不回来。
    try {
      conn.close()
    } catch {
      /* 已异常时放弃关闭 */
    }
    throw err
  }
  db = conn
}

/**
 * 在不动用户库的前提下，验证「这份数据库文件能否被本版本打开并跑完迁移」。
 *
 * 数据包导入在换装**之前**对暂存副本调用它：包内库版本过旧、迁移会失败时直接中止，
 * 用户库与原件目录分毫未动（此前是先覆盖库再补跑迁移，失败时旧库已被换掉）。
 * 迁移成功会写进暂存副本，随后 rename 到位即是已完成迁移的库。
 */
export function verifyDbMigratable(dbPath: string): void {
  const conn = new DatabaseSync(dbPath)
  try {
    conn.exec('PRAGMA foreign_keys = ON')
    migrate(conn)
  } finally {
    try {
      conn.close()
    } catch {
      /* 已异常时放弃关闭 */
    }
  }
}

/** 取全局数据库连接；尚未 initDb 时自动初始化（SQLite 是同步 API，直接返回连接） */
export function getDb(): DatabaseSync {
  if (!db) initDb()
  return db as DatabaseSync
}

/** 数据库「代」：每次**成功**换装 +1；长任务用它判断期间库是否真的被替换过 */
let dbEpoch = 0

export function getDbEpoch(): number {
  return dbEpoch
}

export function bumpDbEpoch(): void {
  dbEpoch += 1
}

/** 关闭并清空单例连接（数据包导入替换数据库文件前调用；之后 getDb() 会重开新文件） */
export function closeDb(): void {
  if (db) {
    try {
      db.close()
    } catch {
      /* 连接已异常时放弃关闭 */
    }
    db = null
  }
}

/** 原件存储目录：userData/files（导入时把原始文件拷到这里），不存在则自动创建 */
export function getFilesDir(): string {
  if (!filesDir) {
    filesDir = join(app.getPath('userData'), 'files')
    mkdirSync(filesDir, { recursive: true })
  }
  return filesDir
}

/** 读 settings 表单个键值；未设置时返回 undefined */
export function getSetting(key: string): string | undefined {
  const row = getDb()
    .prepare('SELECT value FROM settings WHERE key = ?')
    .get(key) as { value: string } | undefined
  return row?.value
}

/** 写 settings 表（UPSERT：存在则覆盖） */
export function setSetting(key: string, value: string): void {
  getDb()
    .prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
    )
    .run(key, value)
}
