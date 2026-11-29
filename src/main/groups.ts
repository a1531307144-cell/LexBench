// 分类文件夹（用户自建）：每个文档类型下各自一套，可按需增删改
// 语义：同类型下不允许重名（UNIQUE(doc_type,name)，比笔记侧的同级查重更严格）；
//       迁移 022 起支持嵌套（parent_id），删除文件夹时子夹提升到父层、
//       其中文档移入「未分类」（不随之删除）；
//       导入文档时由 library.ts 的 resolveGroupId 按名称自动找组/建组。

import { ipcMain } from 'electron'
import type { DatabaseSync } from 'node:sqlite'
import { isSelfOrDescendant } from '../shared/noteFolders'
import type { DocGroupRow, DocType } from '../shared/types'
import { getDb } from './db'

/** node:sqlite 原始行 → DocGroupRow（数值列统一 Number 收窄） */
function toGroupRow(row: Record<string, unknown>): DocGroupRow {
  return {
    id: Number(row['id']),
    doc_type: String(row['doc_type']) as DocType,
    name: String(row['name']),
    parent_id: row['parent_id'] === null || row['parent_id'] === undefined ? null : Number(row['parent_id']),
    created_at: String(row['created_at']),
    doc_count: Number(row['doc_count'] ?? 0)
  }
}

/** 分组存在性校验 */
function requireGroup(db: DatabaseSync, id: number): void {
  const row = db.prepare('SELECT id FROM doc_groups WHERE id=?').get(id)
  if (row === undefined) throw new Error('分类文件夹不存在')
}

/** 名称为空或同类型下重名时拒绝（改名时排除自身） */
function assertNameUsable(db: DatabaseSync, docType: string, name: string, exceptId?: number): string {
  const trimmed = (name ?? '').trim()
  if (!trimmed) throw new Error('分类名称不能为空')
  const dup = exceptId
    ? db
        .prepare('SELECT id FROM doc_groups WHERE doc_type=? AND name=? AND id<>?')
        .get(docType, trimmed, exceptId)
    : db.prepare('SELECT id FROM doc_groups WHERE doc_type=? AND name=?').get(docType, trimmed)
  if (dup !== undefined) throw new Error('已存在同名分类')
  return trimmed
}

export function registerGroupsIpc(): void {
  // 列表：按类型过滤（不传为全部），带各文件夹文档数与父夹 id；按用户拖动排序（sort_order）返回
  ipcMain.handle('groups:list', (_e, docType?: DocType): DocGroupRow[] => {
    const db = getDb()
    const sql =
      'SELECT g.*, (SELECT COUNT(*) FROM documents d WHERE d.group_id = g.id) AS doc_count FROM doc_groups g' +
      (docType ? ' WHERE g.doc_type=?' : '') +
      ' ORDER BY g.sort_order, g.id'
    const rows = (docType ? db.prepare(sql).all(docType) : db.prepare(sql).all()) as unknown as Array<
      Record<string, unknown>
    >
    return rows.map(toGroupRow)
  })

  // 新建：名称为空 / 重名拒绝；parentId 可选（层级模式在子层新建时传入）
  ipcMain.handle(
    'groups:create',
    (_e, docType: DocType, name: string, parentId?: number | null): DocGroupRow => {
      const db = getDb()
      const trimmed = assertNameUsable(db, String(docType), name)
      let parent: number | null = null
      if (parentId !== undefined && parentId !== null) {
        const pid = Number(parentId)
        const prow = db
          .prepare('SELECT doc_type FROM doc_groups WHERE id=?')
          .get(pid) as { doc_type: string } | undefined
        if (!prow) throw new Error('父文件夹不存在')
        if (prow.doc_type !== String(docType)) throw new Error('父文件夹类型不匹配')
        parent = pid
      }
      const info = db
        .prepare('INSERT INTO doc_groups(doc_type, name, parent_id) VALUES(?,?,?)')
        .run(String(docType), trimmed, parent)
      const row = db
        .prepare('SELECT id, doc_type, name, parent_id, created_at, 0 AS doc_count FROM doc_groups WHERE id=?')
        .get(Number(info.lastInsertRowid)) as Record<string, unknown>
      return toGroupRow(row)
    }
  )

  // 改名：同类型下查重（排除自身）；文档随组走（documents.category 冗余副本同步更新）
  ipcMain.handle('groups:rename', (_e, id: number, name: string): void => {
    const db = getDb()
    const groupId = Number(id)
    const cur = db.prepare('SELECT doc_type, name FROM doc_groups WHERE id=?').get(groupId) as
      | { doc_type: string; name: string }
      | undefined
    if (!cur) throw new Error('分类文件夹不存在')
    const oldName = String(cur.name)
    const trimmed = assertNameUsable(db, String(cur.doc_type), name, groupId)
    db.exec('BEGIN')
    try {
      db.prepare('UPDATE doc_groups SET name=? WHERE id=?').run(trimmed, groupId)
      db.prepare('UPDATE documents SET category=? WHERE group_id=?').run(trimmed, groupId)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
    void oldName
  })

  // 拖动排序：按传入的 id 顺序重写 sort_order（只影响同一类型下的展示顺序）
  ipcMain.handle('groups:reorder', (_e, ids: number[]): void => {
    const db = getDb()
    const list = Array.isArray(ids) ? ids.map((x) => Number(x)).filter((x) => Number.isFinite(x)) : []
    if (list.length === 0) return
    const stmt = db.prepare('UPDATE doc_groups SET sort_order=? WHERE id=?')
    db.exec('BEGIN')
    try {
      list.forEach((gid, index) => stmt.run(index, gid))
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  })

  // 删除：子夹提升到被删夹的父层（与 note_groups 同一语义），其中文档移入「未分类」
  // （group_id 置空、category 同步清空），文档本身保留
  ipcMain.handle('groups:remove', (_e, id: number): void => {
    const db = getDb()
    const groupId = Number(id)
    requireGroup(db, groupId)
    const parentRow = db.prepare('SELECT parent_id FROM doc_groups WHERE id=?').get(groupId) as
      | { parent_id: number | null }
      | undefined
    const parentId = parentRow ? (parentRow.parent_id === null ? null : Number(parentRow.parent_id)) : null
    db.exec('BEGIN')
    try {
      db.prepare('UPDATE doc_groups SET parent_id=? WHERE parent_id=?').run(parentId, groupId)
      db.prepare("UPDATE documents SET group_id=NULL, category='' WHERE group_id=?").run(groupId)
      db.prepare('DELETE FROM doc_groups WHERE id=?').run(groupId)
      db.exec('COMMIT')
    } catch (e) {
      db.exec('ROLLBACK')
      throw e
    }
  })

  // 移动文件夹到另一父层（层级模式拖拽归组）：校验同类型 + 禁止拖进自己/自己的后代
  ipcMain.handle('groups:reparent', (_e, id: number, parentId: number | null): void => {
    const db = getDb()
    const groupId = Number(id)
    const row = db
      .prepare('SELECT doc_type, parent_id FROM doc_groups WHERE id=?')
      .get(groupId) as { doc_type: string; parent_id: number | null } | undefined
    if (!row) throw new Error('分类文件夹不存在')
    let parent: number | null = null
    if (parentId !== null && parentId !== undefined) {
      const pid = Number(parentId)
      if (pid === groupId) throw new Error('不能移动到自身')
      const prow = db
        .prepare('SELECT doc_type FROM doc_groups WHERE id=?')
        .get(pid) as { doc_type: string } | undefined
      if (!prow) throw new Error('目标文件夹不存在')
      if (prow.doc_type !== row.doc_type) throw new Error('目标文件夹类型不匹配')
      // 环校验：目标不能是自己或自己的后代（沿 parent 链上溯）
      const rows = db
        .prepare('SELECT id, parent_id FROM doc_groups WHERE doc_type=?')
        .all(row.doc_type) as unknown as Array<{ id: number; parent_id: number | null }>
      const parentOf = new Map(rows.map((r) => [r.id, r.parent_id === null ? null : Number(r.parent_id)]))
      if (isSelfOrDescendant(pid, groupId, (x) => parentOf.get(x) ?? null)) {
        throw new Error('不能移动到自己或自己的子文件夹里')
      }
      parent = pid
    }
    if ((row.parent_id === null ? null : Number(row.parent_id)) === parent) return
    db.prepare('UPDATE doc_groups SET parent_id=? WHERE id=?').run(parent, groupId)
  })
}
