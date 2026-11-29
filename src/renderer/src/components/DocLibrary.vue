<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import ConfirmModal from './ConfirmModal.vue'
import SelectMenu from './SelectMenu.vue'
import type { SelectMenuOption } from './SelectMenu.vue'
import { aggregateSubtreeCounts, isSelfOrDescendant, nextUntitledName } from '@shared/noteFolders'
import type { DocGroupRow, DocumentRow, DocType, FolderMode } from '@shared/types'

const props = defineProps<{
  documents: DocumentRow[]
  groups: DocGroupRow[]
  /** 分类方案（全局统一）：tree=Finder 进入式（默认）；flat=现状两栏 */
  folderMode: FolderMode
}>()

const emit = defineEmits<{
  open: [id: number]
  /** 删除走 App 的 ConfirmModal（不使用原生 confirm） */
  remove: [doc: DocumentRow]
  /** 一键标记已复查（needs_review → parsed） */
  'mark-reviewed': [id: number]
  /** 分类文件夹增删改 / 文档改归属后：App 据此重取分组与文档 */
  'groups-changed': []
  /** 拖动排序后：App 据此重取文档列表（新的 sort_order 在库里） */
  'docs-changed': []
  /** 切换分类方案（App 写 settings 并同步另一面板） */
  'set-folder-mode': [mode: FolderMode]
  error: [message: string]
}>()

const typeNames: Record<string, string> = {
  statute: '法规',
  case: '案例',
  book: '书籍',
  other: '资料'
}

/** 类型分类过滤：全部 / 法规 / 案例 / 书籍 / 资料（与导入时可选类型一致） */
type Filter = 'all' | DocType
const typeFilter = ref<Filter>('all')

/** 分类文件夹筛选：'all'=该类型下不筛文件夹，number=只看该文件夹 */
const groupFilter = ref<'all' | number>('all')

const TYPE_ORDER: DocType[] = ['statute', 'case', 'book', 'other']

/** 各类型计数（0 计数的分类不出现在过滤条里） */
const counts = computed(() => {
  const c: Record<string, number> = {}
  for (const d of props.documents) c[d.doc_type] = (c[d.doc_type] ?? 0) + 1
  return c
})

const filters = computed(() => {
  const list: Array<{ key: Filter; label: string; count: number }> = [
    { key: 'all', label: '全部', count: props.documents.length }
  ]
  for (const t of TYPE_ORDER) {
    const n = counts.value[t] ?? 0
    if (n > 0) list.push({ key: t, label: typeNames[t], count: n })
  }
  return list
})

/** 当前类型下的文档（typeFilter=all 即全部） */
const typeDocs = computed(() =>
  typeFilter.value === 'all'
    ? props.documents
    : props.documents.filter((d) => d.doc_type === typeFilter.value)
)

/** flat 模式右列文档：选中根夹 = 该子树全部文档（与聚合徽标同口径，避免「计数 N 篇但看不到」） */
const filtered = computed(() => {
  const base = typeDocs.value
  if (groupFilter.value === 'all') return base
  const gid = groupFilter.value
  if (props.folderMode === 'tree') return base.filter((d) => d.group_id === gid)
  const groups = props.groups
  const parentOf = (id: number): number | null =>
    groups.find((g) => g.id === id)?.parent_id ?? null
  return base.filter((d) => {
    const dg = d.group_id
    if (dg === gid) return true
    if (dg === null) return false
    return isSelfOrDescendant(dg, gid, parentOf)
  })
})

// ---------- 分类文件夹：筛选 / 新建 / 改名 / 删除 ----------

/** 分类行：仅具体类型 + 该类型下有文档时出现（含只有「未分类」文档、尚无任何文件夹的情形） */
const showGroupBar = computed(() => typeFilter.value !== 'all' && typeDocs.value.length > 0)

/** 当前类型下的根层分类文件夹（平级模式左列只列根层；子夹不单独显示，计数已聚合） */
const typeGroups = computed(() =>
  typeFilter.value === 'all'
    ? []
    : props.groups.filter((g) => g.doc_type === typeFilter.value && (g.parent_id ?? null) === null)
)

/** 正在内联新建（输入框） */
const creating = ref(false)
const createName = ref('')
/** 本次内联新建是否已被 Esc 取消（blur 时不再提交） */
let createCanceled = false
/** 正在内联改名的文件夹 id */
const renamingId = ref<number | null>(null)
const renameName = ref('')
/** 待确认删除的文件夹（走 ConfirmModal） */
const pendingGroupDelete = ref<DocGroupRow | null>(null)
/** 正在为该文档选择文件夹（行内 select） */
const moveDocId = ref<number | null>(null)

const groupDeleteMessage = computed(() => {
  const g = pendingGroupDelete.value
  if (!g) return ''
  const kids = props.groups.filter((x) => x.parent_id === g.id).length
  const kidText = kids > 0 ? `它的 ${kids} 个子文件夹将上提到原父层，` : ''
  return `删除分类「${g.name}」？${kidText}其中 ${g.doc_count} 篇文档将移入「未分类」，不会删除文档。`
})

/** 点击文件夹行的 ✕：填入待删除目标，弹出确认框（此前缺失该函数导致删除入口无响应） */
function askRemoveGroup(g: DocGroupRow): void {
  pendingGroupDelete.value = g
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e ?? '')
}

/** 内联输入框出现后立即取焦（函数 ref） */
function focusOn(el: unknown): void {
  if (el instanceof HTMLInputElement) void nextTick(() => el.focus())
}

/** IME 组合中的回车是「确认候选」不是提交（keyCode 229 兼容旧实现） */
function isImeEnter(e: KeyboardEvent): boolean {
  return e.isComposing || e.keyCode === 229
}

/** 内联新建回车：按当前模式分派到对应落点 */
function onCommitCreateKey(e: KeyboardEvent): void {
  if (isImeEnter(e)) return
  e.stopPropagation()
  e.preventDefault()
  if (props.folderMode === 'tree') void commitCreateFinder()
  else void commitCreate()
}

/** 内联重命名回车 */
function onRenameKey(g: DocGroupRow, e: KeyboardEvent): void {
  if (isImeEnter(e)) return
  e.stopPropagation()
  e.preventDefault()
  void confirmRename(g)
}

/** 内联重命名 Esc：IME 组合中把 Esc 还给输入法 */
function onRenameEsc(e: KeyboardEvent): void {
  if (isImeEnter(e)) return
  renamingId.value = null
}

/** 收起所有内联编辑器（切换类型 / 打开另一个编辑器时调用，避免多个输入框并存） */
function cancelEditors(): void {
  creating.value = false
  createName.value = ''
  renamingId.value = null
  renameName.value = ''
  moveDocId.value = null
}

// 切换类型：文件夹筛选与内联编辑器都要归位（不同类型各有各的文件夹）
watch(typeFilter, () => {
  groupFilter.value = 'all'
  cancelEditors()
})

function startCreate(): void {
  cancelEditors()
  createCanceled = false
  createName.value = ''
  creating.value = true
}

/** Esc 取消：置位标记，避免输入框卸载时触发的 blur 又把它建出来 */
function cancelCreate(): void {
  createCanceled = true
  creating.value = false
  createName.value = ''
}

/** 失焦提交：Esc 取消过的不再建；提交本身已把 creating 置 false，重复 blur 直接返回 */
function onCreateBlur(): void {
  if (createCanceled) {
    createCanceled = false
    return
  }
  void commitCreate()
}

async function commitCreate(): Promise<void> {
  if (typeFilter.value === 'all') return
  if (!creating.value) return
  const typed = createName.value.trim()
  creating.value = false
  createName.value = ''
  // 空名默认「未命名文件夹」；失焦即建，无需回车
  const name =
    typed ||
    nextUntitledName(
      props.groups.filter((g) => g.doc_type === typeFilter.value).map((g) => g.name)
    )
  try {
    const g = await window.lexbench.groups.create(typeFilter.value, name)
    groupFilter.value = g.id // 新建后自动选中
    emit('groups-changed')
  } catch (e) {
    emit('error', errText(e))
  }
}

function startRename(g: DocGroupRow): void {
  cancelEditors()
  renameName.value = g.name
  renamingId.value = g.id
}

async function confirmRename(g: DocGroupRow): Promise<void> {
  const name = renameName.value.trim()
  renamingId.value = null
  if (!name || name === g.name) return
  try {
    await window.lexbench.groups.rename(g.id, name)
    emit('groups-changed')
  } catch (e) {
    emit('error', errText(e))
  }
}

async function confirmRemoveGroup(): Promise<void> {
  const g = pendingGroupDelete.value
  if (!g) return
  try {
    await window.lexbench.groups.remove(g.id)
    if (groupFilter.value === g.id) groupFilter.value = 'all'
    emit('groups-changed')
  } catch (e) {
    emit('error', errText(e))
  } finally {
    pendingGroupDelete.value = null
  }
}

/** 该文档类型下的根层分组（移动菜单用；平级语义只归到根层，子夹先在层级模式里摆好） */
function groupsOfType(t: DocType): DocGroupRow[] {
  return props.groups.filter((g) => g.doc_type === t && (g.parent_id ?? null) === null)
}

/** 「移动到…」选项（SelectMenu 用） */
function moveOptions(d: DocumentRow): SelectMenuOption[] {
  return [
    { value: '', label: '移动到…' },
    { value: 'none', label: '移出文件夹' },
    ...groupsOfType(d.doc_type).map((g) => ({ value: String(g.id), label: g.name }))
  ]
}

function onMovePick(d: DocumentRow, v: string): void {
  void moveDoc(d, v)
}

// ---------- 分类方案（2026-11-29 用户定：全局 tree 默认；文档库 tree = Finder 进入式） ----------

type CrumbSeg = { kind: 'type'; type: DocType } | { kind: 'folder'; id: number }

/** Finder 导航栈：[] = 根层（四类型入口）；[type] = 类型层；[type, folder…] = 文件夹层 */
const crumb = ref<CrumbSeg[]>([])

const currentType = computed<DocType | null>(() => {
  for (const s of crumb.value) if (s.kind === 'type') return s.type
  return null
})

const currentFolderId = computed<number | null>(() => {
  for (let i = crumb.value.length - 1; i >= 0; i -= 1) {
    const s = crumb.value[i]
    if (s.kind === 'folder') return s.id
  }
  return null
})

/** 当前层的子文件夹（tree 模式） */
const levelFolders = computed(() => {
  const t = currentType.value
  if (!t) return []
  const pid = currentFolderId.value
  return props.groups.filter((g) => g.doc_type === t && (g.parent_id ?? null) === pid)
})

/** 当前层直属文档（tree 模式；类型层 = 未分类文档） */
const levelDocs = computed(() => {
  const t = currentType.value
  if (!t) return []
  const gid = currentFolderId.value
  return props.documents.filter((d) => d.doc_type === t && (d.group_id ?? null) === gid)
})

/** 根层四类型入口（tree 模式）：0 篇的类型也渲染，允许进层预建文件夹 */
const rootTypeCards = computed(() =>
  TYPE_ORDER.map((t) => ({ type: t, label: typeNames[t], count: counts.value[t] ?? 0 }))
)

/** 面包屑段名（含类型段） */
function crumbName(seg: CrumbSeg): string {
  return seg.kind === 'type' ? typeNames[seg.type] : props.groups.find((g) => g.id === seg.id)?.name ?? '…'
}

function enterType(t: DocType): void {
  cancelEditors()
  crumb.value = [{ kind: 'type', type: t }]
}

function enterFolder(g: DocGroupRow): void {
  cancelEditors()
  crumb.value = [...crumb.value, { kind: 'folder', id: g.id }]
}

/** 面包屑回溯：depth=0 回根层；depth=i 保留前 i 段 */
function goTo(depth: number): void {
  cancelEditors()
  crumb.value = crumb.value.slice(0, depth)
}

function goBack(): void {
  goTo(crumb.value.length - 1)
}

/** 文件夹被删（别处）时把失效层级退掉，避免停在孤儿层 */
watch(
  () => props.groups,
  () => {
    const valid = new Set(props.groups.map((g) => g.id))
    crumb.value = crumb.value.filter((s) => s.kind === 'type' || valid.has((s as { id: number }).id))
  },
  { deep: false }
)

/** 模式切换时两边落点互相同步：flat→tree 带上当前类型；tree→flat 选中当前类型 */
watch(
  () => props.folderMode,
  (mode) => {
    cancelEditors()
    dropFolderId.value = null
    dropCrumbDepth.value = null
    dropBlank.value = false
    if (mode === 'flat') {
      const t = currentType.value
      crumb.value = []
      if (t) typeFilter.value = t
    } else {
      groupFilter.value = 'all'
      crumb.value = typeFilter.value === 'all' ? [] : [{ kind: 'type', type: typeFilter.value as DocType }]
    }
  }
)

/** flat 模式的文件夹计数：含全部后代（子夹不单独显示，内容不丢） */
const aggCounts = computed(() => {
  const m = new Map<number, number>()
  for (const t of TYPE_ORDER) {
    const rows = props.groups
      .filter((g) => g.doc_type === t)
      .map((g) => ({ id: g.id, parent_id: g.parent_id, count: g.doc_count }))
    for (const [id, c] of aggregateSubtreeCounts(rows)) m.set(id, c)
  }
  return m
})

function folderCount(g: DocGroupRow): number {
  return props.folderMode === 'flat' ? (aggCounts.value.get(g.id) ?? g.doc_count) : g.doc_count
}

// ---------- Finder 拖拽：文档→文件夹改归属；文件夹→文件夹/面包屑/空白改父层 ----------

const dragDoc = ref<number | null>(null)
const dragFolder = ref<number | null>(null)
const dropFolderId = ref<number | null>(null)
const dropCrumbDepth = ref<number | null>(null)
const dropBlank = ref(false)

function onFinderDocDragStart(d: DocumentRow, e: DragEvent): void {
  dragDoc.value = d.id
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', String(d.id))
    // 平行视图用它识别「从文档库拖一篇文档进阅读窗」
    e.dataTransfer.setData('application/x-lexbench-doc', String(d.id))
  }
}

function onFinderFolderDragStart(g: DocGroupRow, e: DragEvent): void {
  dragFolder.value = g.id
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', String(g.id))
  }
}

function onFinderDragEnd(): void {
  dragDoc.value = null
  dragFolder.value = null
  dropFolderId.value = null
  dropCrumbDepth.value = null
  dropBlank.value = false
}

/** 文件夹卡作为落点：拖文档 = 改归属进该夹；拖文件夹 = 移进该夹（父层校验在主进程） */
function onFinderFolderDragOver(g: DocGroupRow, e: DragEvent): void {
  if (dragDoc.value === null && dragFolder.value === null) return
  if (dragFolder.value === g.id) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  dropFolderId.value = g.id
}

function onFinderFolderDragLeave(g: DocGroupRow): void {
  if (dropFolderId.value === g.id) dropFolderId.value = null
}

async function onFinderFolderDrop(g: DocGroupRow): Promise<void> {
  const docId = dragDoc.value
  const folderId = dragFolder.value
  onFinderDragEnd()
  if (docId !== null) {
    const d = props.documents.find((x) => x.id === docId)
    if (d) await moveDoc(d, String(g.id))
    return
  }
  if (folderId !== null && folderId !== g.id) {
    try {
      await window.lexbench.groups.reparent(folderId, g.id)
      emit('groups-changed')
    } catch (e) {
      emit('error', errText(e))
    }
  }
}

/** 面包屑段作为落点：depth=0 根层（文档移出文件夹 / 文件夹提根）；>0 对应文件夹层 */
function onCrumbDragOver(depth: number, e: DragEvent): void {
  if (dragDoc.value === null && dragFolder.value === null) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  dropCrumbDepth.value = depth
}

function onCrumbDragLeave(depth: number): void {
  if (dropCrumbDepth.value === depth) dropCrumbDepth.value = null
}

async function onCrumbDrop(depth: number): Promise<void> {
  const docId = dragDoc.value
  const folderId = dragFolder.value
  onFinderDragEnd()
  // depth 0 = 根层（文档移出文件夹）；depth i = crumb 前 i 段所对应的层
  const seg = crumb.value[depth - 1]
  const targetGid: number | null = seg && seg.kind === 'folder' ? seg.id : null
  if (docId !== null) {
    const d = props.documents.find((x) => x.id === docId)
    if (d) await moveDoc(d, targetGid === null ? 'none' : String(targetGid))
    return
  }
  if (folderId !== null) {
    try {
      await window.lexbench.groups.reparent(folderId, targetGid)
      emit('groups-changed')
    } catch (e) {
      emit('error', errText(e))
    }
  }
}

/** 网格空白作为落点：归当前层（类型层=未分类） */
function onBlankDragOver(e: DragEvent): void {
  if (dragDoc.value === null && dragFolder.value === null) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  dropBlank.value = true
}

async function onBlankDrop(): Promise<void> {
  const docId = dragDoc.value
  const folderId = dragFolder.value
  const targetGid = currentFolderId.value
  onFinderDragEnd()
  if (docId !== null) {
    const d = props.documents.find((x) => x.id === docId)
    if (d) await moveDoc(d, targetGid === null ? 'none' : String(targetGid))
    return
  }
  if (folderId !== null) {
    try {
      await window.lexbench.groups.reparent(folderId, targetGid)
      emit('groups-changed')
    } catch (e) {
      emit('error', errText(e))
    }
  }
}

/** Finder 内联新建落点：当前层（类型层建根层文件夹，文件夹层建子文件夹） */
async function commitCreateFinder(): Promise<void> {
  const t = currentType.value
  if (!t || !creating.value) return
  const typed = createName.value.trim()
  creating.value = false
  createName.value = ''
  const name =
    typed ||
    nextUntitledName(
      // UNIQUE(doc_type,name) 是类型内跨层约束：自动命名按全类型查重，避免「当前层没有、别的层有」撞名
      props.groups.filter((g) => g.doc_type === t).map((g) => g.name)
    )
  try {
    await window.lexbench.groups.create(t, name, currentFolderId.value)
    emit('groups-changed')
  } catch (e) {
    emit('error', errText(e))
  }
}

/** 失焦提交（Finder 版，走当前层落点） */
function onCreateBlurFinder(): void {
  if (createCanceled) {
    createCanceled = false
    return
  }
  void commitCreateFinder()
}

// ---------- 文件夹拖动排序 ----------

const draggingGroupId = ref<number | null>(null)
const dragOverId = ref<number | null>(null)
const dragOverAfter = ref(false)

// ---------- 文档拖动排序（同一套手感，作用在右侧的文档卡片上）----------
const draggingDocId = ref<number | null>(null)
const dragOverDocId = ref<number | null>(null)
const dragOverDocAfter = ref(false)

function onDocDragStart(d: DocumentRow, e: DragEvent): void {
  draggingDocId.value = d.id
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', String(d.id))
    // 平行视图用它识别“从文档库拖一篇文档进阅读窗”，普通库内排序仍走 text/plain
    e.dataTransfer.setData('application/x-lexbench-doc', String(d.id))
  }
}

function onDocDragOver(d: DocumentRow, e: DragEvent): void {
  if (draggingDocId.value === null || draggingDocId.value === d.id) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  dragOverDocId.value = d.id
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  dragOverDocAfter.value = e.clientY > rect.top + rect.height / 2
}

function onDocDragEnd(): void {
  draggingDocId.value = null
  dragOverDocId.value = null
  dragOverDocAfter.value = false
}

/** 放下：把被拖的文档插到目标卡片前/后，按本文件夹内的新顺序整体重排 */
async function onDocDrop(d: DocumentRow): Promise<void> {
  const dragged = draggingDocId.value
  const after = dragOverDocAfter.value
  onDocDragEnd()
  if (dragged === null || dragged === d.id) return
  const before = filtered.value.map((x) => x.id)
  const ids = [...before]
  const from = ids.indexOf(dragged)
  if (from < 0) return
  ids.splice(from, 1)
  const targetIdx = ids.indexOf(d.id)
  if (targetIdx < 0) return
  ids.splice(after ? targetIdx + 1 : targetIdx, 0, dragged)
  if (ids.join(',') === before.join(',')) return
  // 把子集的新相对顺序合并回**全量**顺序再提交：sort_order 是全局列，
  // 只传当前筛选视图的子集会把它写成 0..k-1，与其它文档撞号并打乱「全部」视图。
  const subset = new Set(ids)
  const full = props.documents.map((x) => x.id)
  const slots: number[] = []
  full.forEach((id, i) => {
    if (subset.has(id)) slots.push(i)
  })
  const merged = [...full]
  slots.forEach((pos, i) => {
    merged[pos] = ids[i]!
  })
  try {
    await window.lexbench.library.reorder(merged)
    emit('docs-changed')
  } catch (e) {
    emit('error', errText(e))
  }
}

function onGroupDragStart(g: DocGroupRow, e: DragEvent): void {
  draggingGroupId.value = g.id
  if (e.dataTransfer) {
    e.dataTransfer.effectAllowed = 'move'
    e.dataTransfer.setData('text/plain', String(g.id))
  }
}

function onGroupDragOver(g: DocGroupRow, e: DragEvent): void {
  if (draggingGroupId.value === null || draggingGroupId.value === g.id) return
  e.preventDefault()
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'move'
  dragOverId.value = g.id
  const rect = (e.currentTarget as HTMLElement).getBoundingClientRect()
  dragOverAfter.value = e.clientY > rect.top + rect.height / 2
}

function onGroupDragEnd(): void {
  draggingGroupId.value = null
  dragOverId.value = null
  dragOverAfter.value = false
}

/** 放下：把被拖的文件夹插到目标行的前/后，按新顺序整体重排 */
async function onGroupDrop(g: DocGroupRow): Promise<void> {
  const dragged = draggingGroupId.value
  const after = dragOverAfter.value
  onGroupDragEnd()
  if (dragged === null || dragged === g.id) return
  const before = typeGroups.value.map((x) => x.id)
  const ids = [...before]
  const from = ids.indexOf(dragged)
  if (from < 0) return
  ids.splice(from, 1)
  const targetIdx = ids.indexOf(g.id)
  if (targetIdx < 0) return
  ids.splice(after ? targetIdx + 1 : targetIdx, 0, dragged)
  if (ids.join(',') === before.join(',')) return
  try {
    await window.lexbench.groups.reorder(ids)
    emit('groups-changed')
  } catch (e) {
    emit('error', errText(e))
  }
}

/**
 * 「移动到…」下拉的收起：点页面其它任何地方、或按 Esc 都应关闭。
 * 此前只有「再点一次 ⇄ / 选一项 / 切类型」才会关，而文档库是 v-show（切视图不卸载），
 * 于是下拉会一直常驻在列表里。
 */
function onDocMouseDown(e: MouseEvent): void {
  if (moveDocId.value === null) return
  const t = e.target as HTMLElement | null
  // SelectMenu 的触发器与弹出菜单（Teleport 到 body）都算下拉自身，不算「点了别处」
  if (
    t?.closest('.move-select') ||
    t?.closest('.move-btn') ||
    t?.closest('.selmenu-trigger') ||
    t?.closest('.selmenu-pop')
  ) {
    return
  }
  moveDocId.value = null
}

function onDocKeydown(e: KeyboardEvent): void {
  if (e.key === 'Escape' && moveDocId.value !== null) moveDocId.value = null
}

onMounted(() => {
  document.addEventListener('mousedown', onDocMouseDown, true)
  window.addEventListener('keydown', onDocKeydown)
})

onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocMouseDown, true)
  window.removeEventListener('keydown', onDocKeydown)
})

/** 移动文档到文件夹：'none'=移出，''=未选择（占位项，忽略），其余为分组 id */
async function moveDoc(d: DocumentRow, value: string): Promise<void> {
  moveDocId.value = null
  if (value === '') return
  const gid = value === 'none' ? null : Number(value)
  if (gid !== null && Number.isNaN(gid)) return
  if (gid === d.group_id) return
  try {
    await window.lexbench.library.setDocumentGroup(d.id, gid)
    emit('groups-changed')
  } catch (e) {
    emit('error', errText(e))
  }
}
</script>

<template>
  <div class="library">
    <div v-if="documents.length === 0" class="empty">
      <p class="empty-title">还没有导入任何文档</p>
      <p class="empty-line">点击右上角「导入文档」，或把 docx / pdf / txt 拖进窗口</p>
    </div>

    <!-- flat 平级模式：类型过滤条 + 两栏（文档库现状布局） -->
    <template v-if="folderMode === 'flat' && documents.length > 0">
      <div class="filter-row">
        <button
          v-for="f in filters"
          :key="f.key"
          class="filter-chip"
          :class="{ on: typeFilter === f.key }"
          :data-type="f.key"
          @click="typeFilter = f.key"
        >
          {{ f.label }}<span class="filter-count">{{ f.count }}</span>
        </button>
        <span class="filter-flex"></span>
        <div class="mode-switch" role="group" aria-label="分类方案">
          <button type="button" :class="{ on: folderMode === 'flat' }" @click="emit('set-folder-mode', 'flat')">
            平级
          </button>
          <button type="button" :class="{ on: folderMode === 'tree' }" @click="emit('set-folder-mode', 'tree')">
            层级
          </button>
        </div>
      </div>

    <!-- 左：分类文件夹列 ｜ 右：该文件夹下的文件 -->
    <div class="lib-split">
      <div class="folder-col">
        <button
          class="group-row"
          :class="{ on: groupFilter === 'all' }"
          @click="groupFilter = 'all'"
        >
          <span class="gr-name">全部</span>
          <span class="gr-count">{{ typeDocs.length }}</span>
        </button>

        <template v-for="g in typeGroups" :key="g.id">
          <input
            v-if="renamingId === g.id"
            :ref="focusOn"
            v-model="renameName"
            class="group-input"
            type="text"
            @click.stop
            @keydown.enter.stop.prevent="onRenameKey(g, $event)"
            @keydown.esc.stop="onRenameEsc($event)"
            @blur="renamingId = null"
          />
          <button
            v-else
            class="group-row"
            draggable="true"
            :class="{
              on: groupFilter === g.id,
              dragging: draggingGroupId === g.id,
              'drop-before': dragOverId === g.id && !dragOverAfter,
              'drop-after': dragOverId === g.id && dragOverAfter
            }"
            :title="g.name"
            @click="groupFilter = g.id"
            @dragstart="onGroupDragStart(g, $event)"
            @dragover="onGroupDragOver(g, $event)"
            @drop.prevent="onGroupDrop(g)"
            @dragend="onGroupDragEnd"
          >
            <span class="gr-name">{{ g.name }}</span>
            <span v-if="groupFilter !== g.id" class="gr-count">{{ folderCount(g) }}</span>
            <span v-else class="chip-acts" @click.stop>
              <span class="chip-act" title="重命名" @click="startRename(g)">✎</span>
              <span class="chip-act" title="删除分类" @click="askRemoveGroup(g)">✕</span>
            </span>
          </button>
        </template>

        <input
          v-if="creating"
          :ref="focusOn"
          v-model="createName"
          class="group-input"
          type="text"
          placeholder="文件夹名（点击别处即创建）"
          @click.stop
          @keydown.enter.stop.prevent="onCommitCreateKey($event)"
          @keydown.esc.stop="cancelCreate"
          @blur="onCreateBlur"
        />
        <button v-else-if="typeFilter !== 'all'" class="group-row new-row" @click="startCreate">＋ 新建</button>
      </div>

      <div class="doc-col">
        <p v-if="filtered.length === 0" class="doc-empty">该文件夹下暂无文档</p>

        <div
          v-for="d in filtered"
          :key="d.id"
          class="doc-card"
          draggable="true"
          :class="{
            'drop-before': dragOverDocId === d.id && !dragOverDocAfter,
            'drop-after': dragOverDocId === d.id && dragOverDocAfter
          }"
          @click="$emit('open', d.id)"
          @dragstart="onDocDragStart(d, $event)"
          @dragover="onDocDragOver(d, $event)"
          @drop.prevent="onDocDrop(d)"
          @dragend="onDocDragEnd"
        >
          <div class="doc-title">
            {{ d.title }}
            <span v-if="d.status === 'needs_review'" class="warn-chip">需复查</span>
          </div>
          <div class="doc-meta">
            <span class="type-chip" :data-type="d.doc_type">{{ typeNames[d.doc_type] || d.doc_type }}</span>
            <span v-if="d.doc_type === 'statute'" class="meta-item">{{ d.article_count }} 条</span>
            <span class="meta-item">{{ d.imported_at?.slice(0, 10) }}</span>
          </div>
          <div class="doc-acts" @click.stop>
            <button
              v-if="d.status === 'needs_review'"
              class="review-btn"
              title="解析确认无误？点击标记为已复查"
              @click="$emit('mark-reviewed', d.id)"
            >
              标记已复查
            </button>
            <span class="acts-space"></span>
            <button
              class="move-btn"
              title="移动到分类文件夹"
              @click="cancelEditors(); moveDocId = moveDocId === d.id ? null : d.id"
            >
              ⇄
            </button>
            <button class="del-btn" title="删除" @click="$emit('remove', d)">✕</button>
          </div>
          <SelectMenu
            v-if="moveDocId === d.id"
            size="chip"
            placeholder="移动到…"
            title="移动到分类文件夹"
            :options="moveOptions(d)"
            @update:model-value="onMovePick(d, $event)"
          />
        </div>
      </div>
    </div>
    </template>

    <!-- tree 层级模式：Finder 进入式导航（配方与笔记栏一致：返回 + 面包屑 + 图标网格） -->
    <template v-else-if="documents.length > 0">
      <div class="fb-nav">
        <button v-if="crumb.length > 0" class="fb-back" title="返回上一层" @click="goBack">
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <path
              d="M10 3.5L5.5 8L10 12.5"
              fill="none"
              stroke="currentColor"
              stroke-width="1.6"
              stroke-linecap="round"
              stroke-linejoin="round"
            />
          </svg>
        </button>
        <div v-if="crumb.length > 0" class="fb-crumbs">
          <button
            class="fb-crumb"
            :class="{ 'drop-target': dropCrumbDepth === 0 }"
            title="全部文档"
            @click="goTo(0)"
            @dragover="onCrumbDragOver(0, $event)"
            @dragleave="onCrumbDragLeave(0)"
            @drop.prevent="onCrumbDrop(0)"
          >
            全部
          </button>
          <template v-for="(seg, i) in crumb" :key="seg.kind === 'type' ? 't' + seg.type : 'g' + seg.id">
            <svg class="fb-crumb-sep" width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
              <path
                d="M3.5 1.5L6.5 5L3.5 8.5"
                fill="none"
                stroke="currentColor"
                stroke-width="1.3"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
            <span v-if="i === crumb.length - 1" class="fb-crumb cur" :title="crumbName(seg)">
              {{ crumbName(seg) }}
            </span>
            <button
              v-else
              class="fb-crumb"
              :class="{ 'drop-target': dropCrumbDepth === i + 1 }"
              :title="crumbName(seg)"
              @click="goTo(i + 1)"
              @dragover="onCrumbDragOver(i + 1, $event)"
              @dragleave="onCrumbDragLeave(i + 1)"
              @drop.prevent="onCrumbDrop(i + 1)"
            >
              {{ crumbName(seg) }}
            </button>
          </template>
        </div>
        <span v-else class="fb-title">文档库</span>

        <span class="fb-nav-acts">
          <button v-if="currentType" class="fb-icon-btn" title="新建文件夹（落在当前层）" @click="startCreate">
            <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
              <path d="M8 4.5v6M5 7.5h6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" />
              <path
                d="M1.8 5.2a1 1 0 011-1h2.4l1.1 1.2h6a1 1 0 011 1v5.2a1 1 0 01-1 1H2.8a1 1 0 01-1-1z"
                fill="none"
                stroke="currentColor"
                stroke-width="1.2"
              />
            </svg>
          </button>
          <div class="mode-switch" role="group" aria-label="分类方案">
            <button type="button" :class="{ on: folderMode === 'flat' }" @click="emit('set-folder-mode', 'flat')">
              平级
            </button>
            <button type="button" :class="{ on: folderMode === 'tree' }" @click="emit('set-folder-mode', 'tree')">
              层级
            </button>
          </div>
        </span>
      </div>

      <div
        class="fb-body"
        :class="{ 'drop-blank': dropBlank }"
        @dragover.self="onBlankDragOver"
        @dragleave.self="dropBlank = false"
        @drop.self.prevent="onBlankDrop"
      >
        <div class="fb-grid">
          <!-- 根层：四大类型入口 -->
          <template v-if="crumb.length === 0">
            <div
              v-for="c in rootTypeCards"
              :key="c.type"
              class="fb-card fb-type"
              role="button"
              tabindex="0"
              :data-type="c.type"
              @click="enterType(c.type)"
              @keydown.enter.prevent="enterType(c.type)"
              @keydown.space.prevent="enterType(c.type)"
            >
              <span class="fb-type-name">{{ c.label }}</span>
              <span class="fb-type-count">{{ c.count }} 篇</span>
            </div>
          </template>

          <!-- 类型/文件夹层：内联新建 + 文件夹卡 + 文档卡 -->
          <template v-else>
            <div v-if="creating" class="fb-card creating">
              <span class="fb-folder-icon" aria-hidden="true">
                <svg viewBox="0 0 64 64">
                  <path
                    d="M6 16a4 4 0 014-4h12l5 6h27a4 4 0 014 4v30a4 4 0 01-4 4H10a4 4 0 01-4-4z"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2.4"
                  />
                </svg>
              </span>
              <input
                :ref="focusOn"
                v-model="createName"
                class="fb-card-input"
                type="text"
                placeholder="未命名文件夹"
                @click.stop
                @keydown.enter.stop.prevent="onCommitCreateKey($event)"
                @keydown.esc.stop="cancelCreate"
                @blur="onCreateBlurFinder"
              />
            </div>

            <div
              v-for="g in levelFolders"
              :key="'g' + g.id"
              class="fb-card fb-folder"
              role="button"
              tabindex="0"
              :draggable="renamingId !== g.id"
              :class="{ 'drag-over': dropFolderId === g.id }"
              @click="renamingId === g.id || enterFolder(g)"
              @keydown.enter.prevent="enterFolder(g)"
              @keydown.space.prevent="enterFolder(g)"
              @dragstart="onFinderFolderDragStart(g, $event)"
              @dragover="onFinderFolderDragOver(g, $event)"
              @dragleave="onFinderFolderDragLeave(g)"
              @drop.prevent.stop="onFinderFolderDrop(g)"
              @dragend="onFinderDragEnd"
            >
              <span class="fb-folder-icon" :class="{ open: dropFolderId === g.id }" aria-hidden="true">
                <svg viewBox="0 0 64 64">
                  <path
                    d="M6 16a4 4 0 014-4h12l5 6h27a4 4 0 014 4v30a4 4 0 01-4 4H10a4 4 0 01-4-4z"
                    fill="none"
                    stroke="currentColor"
                    stroke-width="2.4"
                  />
                </svg>
              </span>
              <input
                v-if="renamingId === g.id"
                :ref="focusOn"
                v-model="renameName"
                class="fb-card-input"
                type="text"
                @click.stop
                @keydown.enter.stop.prevent="onRenameKey(g, $event)"
                @keydown.esc.stop="onRenameEsc($event)"
                @blur="renamingId = null"
              />
              <template v-else>
                <span class="fb-card-name" :title="g.name">{{ g.name }}</span>
                <span class="fb-card-sub">{{ folderCount(g) }} 篇</span>
                <span class="fb-card-acts" @click.stop>
                  <span class="fb-act" title="重命名" @click="startRename(g)">✎</span>
                  <span class="fb-act" title="删除分类" @click="askRemoveGroup(g)">✕</span>
                </span>
              </template>
            </div>

            <!-- 文档卡：与 flat 模式同一套内容（拖拽走 Finder 归属语义） -->
            <div
              v-for="d in levelDocs"
              :key="'d' + d.id"
              class="doc-card"
              draggable="true"
              @click="$emit('open', d.id)"
              @dragstart="onFinderDocDragStart(d, $event)"
              @dragend="onFinderDragEnd"
            >
              <div class="doc-title">
                {{ d.title }}
                <span v-if="d.status === 'needs_review'" class="warn-chip">需复查</span>
              </div>
              <div class="doc-meta">
                <span class="type-chip" :data-type="d.doc_type">{{ typeNames[d.doc_type] || d.doc_type }}</span>
                <span v-if="d.doc_type === 'statute'" class="meta-item">{{ d.article_count }} 条</span>
                <span class="meta-item">{{ d.imported_at?.slice(0, 10) }}</span>
              </div>
              <div class="doc-acts" @click.stop>
                <button
                  v-if="d.status === 'needs_review'"
                  class="review-btn"
                  title="解析确认无误？点击标记为已复查"
                  @click="$emit('mark-reviewed', d.id)"
                >
                  标记已复查
                </button>
                <span class="acts-space"></span>
                <button class="del-btn" title="删除" @click="$emit('remove', d)">✕</button>
              </div>
            </div>

            <p
              v-if="levelFolders.length === 0 && levelDocs.length === 0 && !creating"
              class="fb-empty"
            >
              这一层还没有文件夹和文档
            </p>
          </template>
        </div>
      </div>
    </template>

    <ConfirmModal
      :visible="pendingGroupDelete !== null"
      title="删除分类"
      :message="groupDeleteMessage"
      danger
      confirm-text="删除"
      @confirm="confirmRemoveGroup"
      @cancel="pendingGroupDelete = null"
    />
  </div>
</template>

<style scoped>
.library {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  padding: 12px 10px 0 12px;
}

.empty {
  padding: 48px 20px;
  text-align: center;
  color: var(--lb-muted);
}

/* ---------- 类型过滤条（横跨两列，不滚动） ---------- */
.filter-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding-bottom: 10px;
  flex-shrink: 0;
}

/* ---------- 左：分类文件夹列 ｜ 右：该文件夹下的文件 ---------- */
.lib-split {
  display: flex;
  flex: 1;
  min-height: 0;
  gap: 8px;
}

.folder-col {
  flex: 0 0 104px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding-bottom: 10px;
}

.doc-col {
  flex: 1;
  min-width: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-right: 2px;
  padding-bottom: 12px;
}

.doc-empty {
  margin: 24px 0;
  text-align: center;
  font-size: 12px;
  color: var(--lb-muted);
}

/* 分类文件夹：竖排列表，不加外框（一行一个，向下堆叠） */
.group-list {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding: 4px 0 2px;
}

.group-row {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 8px 6px 12px;
  border: none;
  border-radius: var(--lb-radius-xs);
  background: transparent;
  color: var(--lb-text);
  font-size: 13px;
  text-align: left;
  cursor: grab;
}

/* 拖动排序：被拖行半透明，目标行上/下沿显示插入位置 */
.group-row.dragging {
  opacity: 0.45;
}

.group-row.drop-before {
  box-shadow: inset 0 2px 0 var(--lb-accent);
}

.group-row.drop-after {
  box-shadow: inset 0 -2px 0 var(--lb-accent);
}

.group-row:hover {
  background: var(--lb-hover);
}

.group-row.on {
  background: var(--lb-accent-soft);
  color: var(--lb-accent);
  font-weight: 600;
}

.group-row.new-row {
  padding-left: 12px;
  color: var(--lb-muted);
  font-size: 12px;
}

.group-row.new-row:hover {
  color: var(--lb-accent);
}

.gr-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.gr-count {
  flex-shrink: 0;
  font-size: 11px;
  color: var(--lb-muted);
  font-weight: 400;
}

.chip-acts {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin-left: 3px;
}

.chip-act {
  font-size: 11px;
  line-height: 1;
  padding: 1px 2px;
  border-radius: var(--lb-radius-micro);
  opacity: 0.7;
}

.chip-act:hover {
  opacity: 1;
  background: var(--lb-err-bg);
}


/* 内联新建 / 改名输入框（竖排列表里占满一行） */
.group-input {
  width: 100%;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--lb-accent-2);
  border-radius: var(--lb-radius-xs);
  background: var(--lb-panel);
  color: var(--lb-text);
  font-size: 13px;
  outline: none;
}

.filter-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 10px;
  border: 1px solid var(--lb-border);
  border-radius: var(--lb-radius-full);
  background: var(--lb-panel);
  color: var(--lb-muted);
  font-size: 12px;
}

.filter-chip:hover {
  border-color: var(--lb-accent-2, #0077ed);
  color: var(--lb-text);
}

.filter-chip.on {
  border-color: var(--lb-accent);
  background: var(--lb-accent-soft);
  color: var(--lb-accent);
  font-weight: 600;
}

.filter-count {
  font-size: 11px;
  opacity: 0.75;
}

.empty-title {
  font-size: 15px;
  font-family: var(--lb-serif);
  margin: 0 0 8px;
  color: var(--lb-text);
}

.empty-line {
  font-size: 13px;
  margin: 0;
}

/* 文件卡片（窄列：标题两行截断 + 一行元信息 + 一行操作） */
.doc-card {
  padding: 8px 9px;
  border: 1px solid var(--lb-border);
  border-radius: var(--lb-radius-l);
  corner-shape: var(--lb-corner-shape);
  cursor: pointer;
  background: var(--lb-panel);
}

/* 悬停上浮 + 渐次进入（悬停手感） */
@media (prefers-reduced-motion: no-preference) {
  .doc-card {
    transition:
      border-color 0.12s ease,
      transform 0.12s ease,
      box-shadow 0.12s ease;
    animation: lb-doc-in 0.16s ease both;
  }

  .doc-card:hover {
    transform: translateY(-1px);
    box-shadow: var(--lb-shadow-1);
  }

  .doc-card:nth-child(1) { animation-delay: 0ms; }
  .doc-card:nth-child(2) { animation-delay: 30ms; }
  .doc-card:nth-child(3) { animation-delay: 60ms; }
  .doc-card:nth-child(4) { animation-delay: 90ms; }
  .doc-card:nth-child(5) { animation-delay: 120ms; }
  .doc-card:nth-child(6) { animation-delay: 150ms; }
  .doc-card:nth-child(7) { animation-delay: 180ms; }
  .doc-card:nth-child(8) { animation-delay: 210ms; }
}

@keyframes lb-doc-in {
  from {
    opacity: 0;
    transform: translateY(6px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

/* 拖动排序时的插入位置指示（与左侧文件夹同一套视觉） */
.doc-card.drop-before {
  box-shadow: inset 0 2px 0 var(--lb-accent);
}

.doc-card.drop-after {
  box-shadow: inset 0 -2px 0 var(--lb-accent);
}

.doc-card:hover {
  border-color: var(--lb-accent-2);
}

.doc-title {
  font-weight: 600;
  font-size: 12.5px;
  line-height: 1.45;
  color: var(--lb-text);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.doc-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 4px;
  font-size: 11px;
  color: var(--lb-muted);
}

.doc-acts {
  display: flex;
  align-items: center;
  gap: 2px;
  margin-top: 4px;
}

.acts-space {
  flex: 1;
}

.warn-chip {
  font-size: 11px;
  font-weight: 400;
  color: var(--lb-warn-fg);
  background: var(--lb-warn-bg);
  border-radius: var(--lb-radius-full);
  padding: 1px 7px;
  margin-left: 6px;
  vertical-align: 1px;
}

.type-chip {
  font-size: 11px;
  padding: 1px 7px;
  border-radius: var(--lb-radius-full);
  background: var(--lb-chip);
  color: var(--lb-muted);
  flex-shrink: 0;
}

.type-chip[data-type='statute'] {
  color: var(--lb-accent);
  background: var(--lb-accent-soft);
}

.meta-item {
  white-space: nowrap;
}

.review-btn {
  border: none;
  background: var(--lb-accent-soft);
  color: var(--lb-accent);
  font-size: 11px;
  padding: 1px 8px;
  border-radius: var(--lb-radius-full);
  flex-shrink: 0;
}

.review-btn:hover {
  background: var(--lb-accent);
  color: var(--lb-on-accent);
}

.move-btn {
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: var(--lb-radius-xs);
  background: transparent;
  color: var(--lb-muted);
  font-size: 13px;
}

.move-btn:hover {
  background: var(--lb-accent-soft);
  color: var(--lb-accent);
}

.del-btn {
  flex-shrink: 0;
  width: 26px;
  height: 26px;
  border: none;
  border-radius: var(--lb-radius-xs);
  background: transparent;
  color: var(--lb-muted);
  font-size: 13px;
}

.del-btn:hover {
  background: var(--lb-err-bg);
  color: var(--lb-accent);
}

/* ---------- 分类方案切换（两处共用一个设置） ---------- */
.filter-flex {
  flex: 1;
}

.mode-switch {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--lb-radius-xs);
  background: var(--lb-chip);
}

.mode-switch button {
  height: 24px;
  padding: 0 10px;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--lb-muted);
  font-size: 12px;
  cursor: pointer;
}

.mode-switch button.on {
  background: var(--lb-panel);
  color: var(--lb-text);
  font-weight: 600;
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08);
}

/* ---------- tree 层级模式：Finder 进入式（配方对齐笔记栏面板） ---------- */
.fb-nav {
  display: flex;
  align-items: center;
  gap: 8px;
  padding-bottom: 10px;
  flex-shrink: 0;
  min-height: 32px;
}

.fb-back {
  flex-shrink: 0;
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--lb-border);
  border-radius: var(--lb-radius-xs);
  background: var(--lb-panel);
  color: var(--lb-text);
  cursor: pointer;
}

.fb-crumbs {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  overflow: hidden;
}

.fb-crumb {
  max-width: 180px;
  padding: 3px 8px;
  border: none;
  border-radius: var(--lb-radius-xs);
  background: transparent;
  color: var(--lb-muted);
  font-size: 13px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;
}

.fb-crumb:hover {
  background: var(--lb-chip);
  color: var(--lb-text);
}

.fb-crumb.cur {
  color: var(--lb-text);
  font-weight: 600;
}

.fb-crumb.drop-target {
  background: var(--lb-accent-soft);
  color: var(--lb-accent);
}

.fb-crumb-sep {
  flex-shrink: 0;
  color: var(--lb-muted);
}

.fb-title {
  font-size: 14px;
  font-weight: 600;
  color: var(--lb-text);
}

.fb-nav-acts {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.fb-icon-btn {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--lb-border);
  border-radius: var(--lb-radius-xs);
  background: var(--lb-panel);
  color: var(--lb-text);
  cursor: pointer;
}

.fb-icon-btn:hover {
  border-color: var(--lb-accent-2);
  color: var(--lb-accent);
}

.fb-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  border-radius: var(--lb-radius-l);
}

.fb-body.drop-blank {
  outline: 2px dashed var(--lb-accent-2);
  outline-offset: -4px;
}

.fb-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(132px, 1fr));
  gap: 8px;
  align-content: start;
  padding: 4px 2px 12px;
}

.fb-card {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 6px;
  padding: 14px 10px 10px;
  border: 1px solid transparent;
  border-radius: var(--lb-radius-l);
  background: transparent;
  cursor: pointer;
  text-align: center;
}

.fb-card:hover {
  background: var(--lb-chip);
}

.fb-card.drag-over {
  background: var(--lb-accent-soft);
  border-color: var(--lb-accent-2);
}

.fb-type {
  min-height: 84px;
  justify-content: center;
}

.fb-type-name {
  font-size: 14px;
  font-weight: 600;
  color: var(--lb-text);
}

.fb-type-count {
  font-size: 12px;
  color: var(--lb-muted);
}

.fb-folder-icon {
  width: 40px;
  height: 40px;
  color: var(--lb-accent-2);
}

.fb-folder-icon svg {
  width: 100%;
  height: 100%;
}

.fb-folder-icon.open {
  color: var(--lb-accent);
}

.fb-card-name {
  max-width: 100%;
  font-size: 13px;
  font-weight: 600;
  color: var(--lb-text);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.fb-card-sub {
  font-size: 11px;
  color: var(--lb-muted);
}

.fb-card-acts {
  position: absolute;
  top: 6px;
  right: 6px;
  display: none;
  gap: 4px;
}

.fb-card:hover .fb-card-acts {
  display: inline-flex;
}

.fb-act {
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--lb-radius-xs);
  background: var(--lb-panel);
  color: var(--lb-muted);
  font-size: 11px;
  cursor: pointer;
}

.fb-act:hover {
  color: var(--lb-accent);
  background: var(--lb-accent-soft);
}

.fb-card-input {
  width: 100%;
  height: 24px;
  padding: 0 6px;
  border: 1px solid var(--lb-accent-2);
  border-radius: var(--lb-radius-xs);
  background: var(--lb-panel);
  color: var(--lb-text);
  font-size: 12px;
  outline: none;
}

.fb-empty {
  grid-column: 1 / -1;
  padding: 28px 0;
  text-align: center;
  color: var(--lb-muted);
  font-size: 13px;
}
</style>
