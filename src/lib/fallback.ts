import { validateImportChapters, type ImportManuscriptInput } from './manuscript-import'
import type { RenameChanges, WikiRenameOperation } from './wiki-rename'
import type {
  EntityState, EntityVersion, EntityInput, EntityRecord, ExportInput, ExportIssueReason, ExportPreflight, HistoryItem, NodeRecord, ProjectData,
  ProjectInput, SearchInput, SearchResult, TrashItem,
} from './types'
import { analyzeConsistency } from './consistency-data'
import { isNodeLocked } from './node-lock'
import { countWords } from './utils'
import { checklistForChapter, parseChecklistTemplate } from './chapter-workflow'

interface StoredHistory extends HistoryItem {
  content: string
}

interface TrashSnapshot {
  nodes: NodeRecord[]
  documents: Record<string, string>
  entities: EntityRecord[]
}

interface FallbackStore {
  data: ProjectData
  documents: Record<string, string>
  importRequests: Record<string, string>
  wikiRenames: Array<WikiRenameOperation & {targetId: string; changes: RenameChanges}>
  annotationTracking: Record<string, import('./types').AnnotationTracking>
  entityHistory: EntityVersion[]
  history: StoredHistory[]
  trash: TrashItem[]
  trashSnapshots: Record<string, TrashSnapshot>
  activities: Array<{ createdAt: string; deltaWords: number }>
}

function entityState(entity: EntityRecord): EntityState { return { title: entity.title, content: entity.content, tags: entity.tags } }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonical((value as Record<string,unknown>)[key])).join(',') + '}'
  return JSON.stringify(value) ?? 'null'
}
function sameEntityState(left: EntityState, right: EntityState) { return canonical(left) === canonical(right) }
function recordEntityVersion(store: FallbackStore, entity: EntityRecord, label: string, named = false) {
  const state = entityState(entity)
  const last = store.entityHistory.filter(version => version.entityId === entity.id).at(-1)
  if (!named && last && sameEntityState(last.state, state)) return
  store.entityHistory.push({ id: uid(), entityId: entity.id, kind: entity.kind, label, createdAt: new Date().toISOString(), state: structuredClone(state) })
}

const memory = new Map<string, FallbackStore>()
const STORAGE_PREFIX = 'novelforge-fallback:'
const NODE_STATUSES = new Set(['not-started', 'draft', 'first-draft', 'editing', 'done', 'locked'])
const ENTITY_KINDS = new Set(['chapter-memory','annotation','character', 'location', 'world', 'timeline', 'foreshadowing', 'outline', 'scene', 'note', 'relationship', 'attachment', 'mention-ignore', 'story-arc', 'prompt-preset', 'inbox', 'checklist-template', 'chapter-checklist'])

function uid() {
  return globalThis.crypto?.randomUUID?.() ?? ('fallback-' + Date.now() + '-' + Math.random().toString(16).slice(2))
}

function storageKey(path: string) {
  return STORAGE_PREFIX + encodeURIComponent(path || 'default')
}

function persist(path: string, store: FallbackStore) {
  memory.set(storageKey(path), store)
  try {
    localStorage.setItem(storageKey(path), JSON.stringify(store))
  } catch {
    // 浏览器隐私模式可能禁用 localStorage，内存 fallback 仍可使用。
  }
}

function readStore(path: string) {
  const key = storageKey(path)
  const cached = memory.get(key)
  if (cached) return cached
  try {
    const raw = localStorage.getItem(key)
    if (raw) {
      const parsed = JSON.parse(raw) as FallbackStore
      parsed.importRequests ??= {}
      parsed.wikiRenames ??= []
      parsed.annotationTracking ??= {}
      parsed.entityHistory ??= []
      parsed.history ??= []
      parsed.trash ??= []
      parsed.trashSnapshots ??= {}
      parsed.activities ??= []
      memory.set(key, parsed)
      return parsed
    }
  } catch {
    // 损坏的浏览器 fallback 不会影响桌面项目。
  }
  return undefined
}

const starterBody = '# 第一章\n\n从这里开始你的故事。\n'

function makeProject(input: ProjectInput, withStarterChapter: boolean): FallbackStore {
  const createdAt = new Date().toISOString()
  const projectId = uid()
  const volumeId = uid()
  const chapterId = uid()
  const chapter: NodeRecord = {
    id: chapterId, kind: 'chapter', parentId: volumeId, title: '第一章', orderIndex: 0,
    status: 'draft', filePath: 'manuscript/volume_001/chapter_001.md', createdAt, updatedAt: createdAt,
  }
  return {
    data: {
      project: {
        formatVersion: 1, id: projectId, title: input.title.trim(), author: input.author.trim(),
        description: input.description.trim(), genre: input.genre.trim(), targetWords: input.targetWords,
        createdAt, updatedAt: createdAt,
      },
      nodes: [{
        id: volumeId, kind: 'volume', parentId: null, title: '第一卷', orderIndex: 0,
        status: 'not-started', filePath: 'manuscript/volume_001', createdAt, updatedAt: createdAt,
      }, ...(withStarterChapter ? [chapter] : [])],
      entities: withStarterChapter ? [fallbackChecklistEntity(chapter, [], createdAt)] : [],
      recovery: [],
    },
    documents: withStarterChapter ? { [chapterId]: starterBody } : {},
    importRequests: {},
    wikiRenames: [],
    annotationTracking: {},
    entityHistory: [],
    history: [],
    trash: [],
    trashSnapshots: {},
    activities: [],
  }
}

function fallbackChecklistEntity(chapter: NodeRecord, entities: EntityRecord[], createdAt = new Date().toISOString()): EntityRecord {
  const template = parseChecklistTemplate(entities.find((entity) => entity.kind === 'checklist-template'))
  const id = uid()
  return {
    id,
    kind: 'chapter-checklist',
    title: `${chapter.title} · Checklist`,
    content: {
      chapterId: chapter.id,
      workflowStatus: 'draft',
      items: template.items.map((item) => ({ ...item, completed: false })),
    },
    tags: ['章节流程'],
    filePath: `checklists/${id}.md`,
    createdAt,
    updatedAt: createdAt,
  }
}

function updateTime(data: ProjectData) {
  data.project.updatedAt = new Date().toISOString()
}

function node(store: FallbackStore, id: string) {
  return store.data.nodes.find((item) => item.id === id)
}

function entity(store: FallbackStore, id: string) {
  return store.data.entities.find((item) => item.id === id)
}

function nodeDescendants(store: FallbackStore, rootId: string) {
  const result: NodeRecord[] = []
  const queue = [rootId]
  while (queue.length) {
    const currentId = queue.shift()
    if (!currentId) continue
    const current = node(store, currentId)
    if (!current) continue
    result.push(current)
    queue.push(...store.data.nodes.filter((item) => item.parentId === currentId).map((item) => item.id))
  }
  return result
}

function validateNodeTarget(store: FallbackStore, kind: NodeRecord['kind'], targetParentId: string | null) {
  const parent = targetParentId ? node(store, targetParentId) : undefined
  if (kind === 'volume' && parent) throw new Error('卷不能移动到其他节点下面')
  if (kind === 'chapter' && parent?.kind !== 'volume') throw new Error('章节只能放在卷下面')
  if (kind === 'section' && parent?.kind !== 'chapter') throw new Error('小节只能放在章节下面')
  return parent
}

function fallbackNodePath(store: FallbackStore, kind: NodeRecord['kind'], parent: NodeRecord | undefined, order: number) {
  const prefix = kind === 'volume'
    ? 'manuscript/volume_'
    : kind === 'chapter'
      ? (parent?.filePath ?? 'manuscript') + '/chapter_'
      : (parent?.filePath ?? 'manuscript/chapter').replace(/\.md$/u, '') + '/section_'
  let index = order + 1
  let candidate = kind === 'volume' ? prefix + String(index).padStart(3, '0') : prefix + String(index).padStart(3, '0') + '.md'
  while (store.data.nodes.some((item) => item.filePath === candidate)) {
    index += 1
    candidate = kind === 'volume' ? prefix + String(index).padStart(3, '0') : prefix + String(index).padStart(3, '0') + '.md'
  }
  return candidate
}

function replaceNodePath(path: string, oldPrefix: string, newPrefix: string) {
  if (path === oldPrefix) return newPrefix
  const boundary = oldPrefix.replace(/\/$/u, '') + '/'
  return path.startsWith(boundary) ? newPrefix.replace(/\/$/u, '') + '/' + path.slice(boundary.length) : path
}

function replaceMarkdownTitle(content: string, title: string) {
  if (content.startsWith('# ')) {
    const end = content.indexOf('\n')
    return '# ' + title + (end < 0 ? '\n' : content.slice(end))
  }
  return '# ' + title + '\n\n' + content
}

function nodeVolumeOrder(store: FallbackStore, current: NodeRecord) {
  if (current.kind === 'volume') return current.orderIndex
  let parentId = current.parentId
  while (parentId) {
    const parent = node(store, parentId)
    if (!parent) return Number.MAX_SAFE_INTEGER
    if (parent.kind === 'volume') return parent.orderIndex
    parentId = parent.parentId
  }
  return Number.MAX_SAFE_INTEGER
}

function escapeHtml(value: string) {
  return value.replace(/&/gu, '&amp;').replace(/</gu, '&lt;').replace(/>/gu, '&gt;').replace(/"/gu, '&quot;').replace(/'/gu, '&#39;')
}

function fallbackHtml(markdown: string) {
  const definitions = new Map<string, string>()
  const bodyLines: string[] = []
  for (const line of markdown.split(/\r?\n/u)) {
    const definition = line.match(/^\s*\[\^([^\]\s]+)\]:\s*(.*)$/u)
    if (definition) definitions.set(definition[1], definition[2])
    else bodyLines.push(line)
  }
  const renderLine = (line: string) => {
    const heading = /^(#{1,6})\s+(.+)$/u.exec(line)
    const escaped = escapeHtml(line).replace(/\[\^([^\]\s]+)\]/gu, (_match, id: string) => '<sup class="footnote-ref"><a href="#fn-' + encodeURIComponent(id) + '">[' + escapeHtml(id) + ']</a></sup>')
    return heading ? '<h' + heading[1].length + '>' + escaped.slice(heading[1].length + 1) + '</h' + heading[1].length + '>' : '<p>' + escaped + '</p>'
  }
  const body = bodyLines.filter(Boolean).map(renderLine).join('')
  const footnotes = [...definitions.entries()].map(([id, definition]) => '<li id="fn-' + encodeURIComponent(id) + '">' + escapeHtml(definition) + '</li>').join('')
  return body + (footnotes ? '<section class="footnotes"><h2>脚注</h2><ol>' + footnotes + '</ol></section>' : '')
}

function fallbackExportSelection(store: FallbackStore, input: ExportInput) {
  const selectedIds = new Set<string>()
  if (input.scope === 'volume') {
    if (!input.volumePath) throw new Error('指定卷导出需要卷路径')
    const volume = store.data.nodes.find(node => node.kind === 'volume' && node.filePath === input.volumePath)
    if (!volume) throw new Error('指定导出卷不存在')
    nodeDescendants(store, volume.id).forEach(node => selectedIds.add(node.id))
  } else if (input.scope === 'chapters') {
    if (!input.nodeIds?.length) throw new Error('指定章节导出需要章节 ID')
    for (const id of input.nodeIds) {
      const descendants = nodeDescendants(store, id)
      if (!descendants.length) throw new Error('指定章节不存在：' + id)
      descendants.forEach((item) => selectedIds.add(item.id))
    }
  }
  const finalIds = new Set(store.data.nodes.filter(node => node.kind === 'chapter' && checklistForChapter(store.data.entities, node.id)?.workflowStatus === 'final').map(node => node.id))
  const report: ExportPreflight = { chapters: 0, sections: 0, excludedChapters: 0, excludedSections: 0, issues: [] }
  let active = store.data.nodes.filter(node => {
    if (input.scope && input.scope !== 'project' && !selectedIds.has(node.id)) return false
    if (node.kind === 'chapter') {
      if (input.onlyFinal && !finalIds.has(node.id)) { report.excludedChapters += 1; return false }
      report.chapters += 1
    }
    if (node.kind === 'section') {
      if (input.includeSections === false || (input.onlyFinal && !finalIds.has(node.parentId ?? ''))) { report.excludedSections += 1; return false }
      report.sections += 1
    }
    return true
  })
  if (input.onlyFinal) {
    const usedVolumes = new Set(active.filter(node => node.kind === 'chapter').map(node => node.parentId))
    active = active.filter(node => node.kind !== 'volume' || usedVolumes.has(node.id))
  }
  return { active, finalIds, report }
}

function withoutFallbackHeading(content: string, title: string) {
  const trimmed = content.replace(/^[\r\n]+/u, '')
  const firstLine = trimmed.split('\n', 1)[0]
  return firstLine.trimEnd() === '# ' + title.trim() ? trimmed.slice(firstLine.length) : content
}

function fallbackExportPreflight(store: FallbackStore, input: ExportInput) {
  const { active, finalIds, report } = fallbackExportSelection(store, input)
  for (const node of active) {
    if (node.kind === 'volume') continue
    const reasons: ExportIssueReason[] = []
    if (node.kind === 'chapter' && !finalIds.has(node.id)) reasons.push('notFinal')
    const body = store.documents[node.id]
    if (body === undefined) reasons.push('unreadable')
    else {
      const content = withoutFallbackHeading(body, node.title).trim()
      if (content.split(/\r?\n/u).every(line => !line.trim() || /^#{1,6}\s/u.test(line.trim()))) reasons.push('empty')
      else if (content === withoutFallbackHeading(starterBody, '第一章').trim()) reasons.push('sample')
    }
    if (reasons.length) report.issues.push({ nodeId: node.id, title: node.title, kind: node.kind, reasons, detail: null })
  }
  return report
}

export function exportText(store: FallbackStore, format: 'markdown' | 'txt' | 'html', input: ExportInput) {
  const title = input.title?.trim() || store.data.project.title
  const author = input.author?.trim() || store.data.project.author
  const includeVolumeTitles = input.includeVolumeTitles !== false
  const includeChapterTitles = input.includeChapterTitles !== false
  const { active, report } = fallbackExportSelection(store, input)
  if (input.onlyFinal && !report.chapters && !report.sections) throw new Error('所选范围没有定稿正文。请扩大范围、标记定稿或取消仅导出定稿章。')
  const roots = active
    .filter((item) => !active.some((candidate) => candidate.id === item.parentId))
    .sort((left, right) => nodeVolumeOrder(store, left) - nodeVolumeOrder(store, right) || left.orderIndex - right.orderIndex || left.id.localeCompare(right.id))
  const renderNode = (current: NodeRecord, level: number): string => {
    const includeTitle = current.kind === 'volume' ? includeVolumeTitles : includeChapterTitles
    const heading = includeTitle
      ? format === 'markdown' ? '\n' + '#'.repeat(Math.max(1, level)) + ' ' + current.title + '\n' : '\n' + current.title + '\n'
      : ''
    const content = withoutFallbackHeading(store.documents[current.id] ?? '', current.title)
    const body = current.kind === 'volume' ? '' : '\n' + content.trim() + '\n'
    const children = active.filter((item) => item.parentId === current.id).sort((a, b) => a.orderIndex - b.orderIndex).map((item) => renderNode(item, level + 1)).join('')
    return heading + body + children
  }
  const rendered = roots.map((root) => renderNode(root, 1)).join('')
  const toc = input.includeToc === false ? '' : format === 'markdown'
    ? '\n## 目录\n\n' + active.filter((item) => item.kind !== 'section').map((item) => '- ' + item.title).join('\n') + '\n\n'
    : ''
  const markdown = '# ' + title + '\n\n作者：' + author + '\n\n' + toc + rendered
  if (format === 'html') {
    const htmlBody = fallbackHtml(markdown)
    return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>' + escapeHtml(title) + '</title></head><body><h1>' + escapeHtml(title) + '</h1><p>作者：' + escapeHtml(author) + '</p>' + htmlBody + '</body></html>'
  }
  return format === 'markdown' ? markdown : title + '\n作者：' + author + '\n\n' + rendered
}

function restoreTrashSnapshot(store: FallbackStore, trash: TrashItem) {
  const snapshot = store.trashSnapshots[trash.id]
  if (!snapshot) throw new Error('此回收站条目没有可恢复的快照')
  const activeNodeIds = new Set(store.data.nodes.map((item) => item.id))
  const activeNodePaths = new Set(store.data.nodes.map((item) => item.filePath))
  const activeEntityIds = new Set(store.data.entities.map((item) => item.id))
  const activeEntityPaths = new Set(store.data.entities.map((item) => item.filePath))
  if (snapshot.nodes.some((item) => activeNodeIds.has(item.id) || activeNodePaths.has(item.filePath))) {
    throw new Error('恢复失败：正文节点或文件路径已经被占用')
  }
  if (snapshot.entities.some((item) => activeEntityIds.has(item.id) || activeEntityPaths.has(item.filePath))) {
    throw new Error('恢复失败：资料条目或文件路径已经被占用')
  }
  const snapshotNodeIds = new Set(snapshot.nodes.map((item) => item.id))
  const availableParentIds = new Set([...activeNodeIds, ...snapshotNodeIds])
  if (snapshot.nodes.some((item) => item.parentId && !availableParentIds.has(item.parentId))) {
    throw new Error('恢复失败：父级节点不存在')
  }
  const restoredNodes = snapshot.nodes.map((item) => ({ ...item }))
  for (const item of restoredNodes) {
    if (item.parentId && !snapshotNodeIds.has(item.parentId)) {
      const siblingCount = store.data.nodes.filter((candidate) => candidate.parentId === item.parentId && candidate.kind === item.kind).length
      item.orderIndex = siblingCount
    }
  }
  store.data.nodes.push(...restoredNodes)
  store.data.entities.push(...snapshot.entities.map((item) => ({ ...item, tags: [...item.tags], content: { ...item.content } })))
  Object.assign(store.documents, snapshot.documents)
  store.trash = store.trash.filter((item) => item.id !== trash.id)
  delete store.trashSnapshots[trash.id]
  updateTime(store.data)
}

export async function fallbackInvoke<T>(command: string, args: Record<string, unknown>): Promise<T> {
  if (command === 'create_project' || command === 'create_import_project') {
    const input = args.input as ProjectInput
    if (!input || typeof input !== 'object') throw new Error('项目输入无效')
    if (typeof input?.path !== 'string' || !input.path.trim()) throw new Error('项目路径不能为空')
    if (typeof input?.title !== 'string' || !input.title.trim()) throw new Error('作品名不能为空')
    if (!Number.isSafeInteger(input?.targetWords) || input.targetWords < 0) throw new Error('目标字数无效')
    if (readStore(input.path)) throw new Error('该浏览器项目已经存在')
    const store = makeProject(input, command === 'create_project')
    persist(input.path, store)
    return store.data as T
  }
  const path = (args.path ?? ((args.input as { projectPath?: string } | undefined)?.projectPath ?? '')) as string
  const input = args.input as Record<string, unknown> | undefined
  const projectPath = (input?.projectPath as string | undefined) ?? path
  const store = readStore(projectPath)
  if (!store) throw new Error('浏览器开发模式中没有找到该项目，请先创建项目。')

  if (command === 'open_project') return store.data as T
  if (command === 'list_documents') return store.data.nodes as T
  if (command === 'get_document') {
    const id = input?.nodeId as string
    const current = node(store, id)
    if (!current) throw new Error('章节不存在')
    if (current.kind === 'volume') throw new Error('卷没有正文文件')
    return { node: current, content: store.documents[id] ?? '', annotationTracking: store.annotationTracking[id] } as T
  }
  if (command === 'import_manuscript') {
    const request = args.input as ImportManuscriptInput
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(request.requestId)) throw new Error('导入请求标识无效')
    const signature = canonical(request)
    if (store.importRequests[request.requestId]) {
      if (store.importRequests[request.requestId] !== signature) throw new Error('请求标识已用于其他操作')
      return store.data as T
    }
    const next = structuredClone(store)
    const parent = validateNodeTarget(next, 'chapter', request.parentId)
    if (!parent || isNodeLocked(next.data.nodes, parent.id)) throw new Error('目标卷已锁定或不可用')
    validateImportChapters(request.chapters, next.data.nodes.filter(item => item.parentId === parent.id).map(item => item.title))
    for (const chapter of request.chapters) {
      for (const char of chapter.content) { const code = char.charCodeAt(0); if (code < 32 && ![9, 10, 13].includes(code)) throw new Error('正文包含二进制控制字符') }
      const orderIndex = Math.max(-1, ...next.data.nodes.filter(item => item.parentId === parent.id).map(item => item.orderIndex)) + 1
      const createdAt = new Date().toISOString()
      const current: NodeRecord = { id: uid(), kind: 'chapter', parentId: parent.id, title: chapter.title.trim(), orderIndex, status: 'draft', filePath: fallbackNodePath(next, 'chapter', parent, orderIndex), createdAt, updatedAt: createdAt }
      next.data.nodes.push(current)
      next.documents[current.id] = chapter.content
    }
    next.importRequests[request.requestId] = signature
    updateTime(next.data)
    persist(projectPath, next)
    return next.data as T
  }
  if (command === 'create_node') {
    const kind = input?.kind as NodeRecord['kind']
    if (input?.parentId !== undefined && input.parentId !== null && typeof input.parentId !== 'string') throw new Error('父节点无效')
    const parentId = (input?.parentId as string | null) ?? null
    const title = (input?.title as string | undefined)?.trim() ?? ''
    if (!['volume', 'chapter', 'section'].includes(kind)) throw new Error('不支持的正文节点类型')
    if (!title) throw new Error('节点标题不能为空')
    const parent = validateNodeTarget(store, kind, parentId)
    const siblings = store.data.nodes.filter((item) => item.parentId === parentId && item.kind === kind)
    const orderIndex = siblings.length
    const createdAt = new Date().toISOString()
    const id = uid()
    const filePath = fallbackNodePath(store, kind, parent, orderIndex)
    const newNode: NodeRecord = {
      id, kind, parentId, title, orderIndex, status: 'not-started', filePath, createdAt, updatedAt: createdAt,
    }
    store.data.nodes.push(newNode)
    if (kind !== 'volume') store.documents[id] = '# ' + title + '\n\n'
    if (kind === 'chapter') store.data.entities.push(fallbackChecklistEntity(newNode, store.data.entities, createdAt))
    updateTime(store.data)
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'rename_node') {
    const current = node(store, input?.nodeId as string)
    if (!current) throw new Error('节点不存在')
    if (isNodeLocked(store.data.nodes, current.id)) throw new Error('正文已锁定，请先解锁')
    const title = typeof input?.title === 'string' ? input.title.trim() : ''
    if (!title) throw new Error('名称不能为空')
    current.title = title
    if (current.kind !== 'volume') store.documents[current.id] = replaceMarkdownTitle(store.documents[current.id] ?? '', title)
    current.updatedAt = new Date().toISOString()
    updateTime(store.data)
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'set_node_status') {
    const current = node(store, input?.nodeId as string)
    if (!current) throw new Error('节点不存在')
    const status = input?.status as string
    if (!NODE_STATUSES.has(status)) throw new Error('状态无效')
    current.status = status
    current.updatedAt = new Date().toISOString()
    updateTime(store.data)
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'reorder_node') {
    const current = node(store, input?.nodeId as string)
    if (!current) throw new Error('节点不存在')
    if (input?.direction !== 'up' && input?.direction !== 'down') throw new Error('排序方向无效')
    const direction = input.direction === 'up' ? -1 : 1
    const other = store.data.nodes.find((item) => item.parentId === current.parentId && item.orderIndex === current.orderIndex + direction)
    if (other) {
      other.orderIndex = current.orderIndex
      current.orderIndex += direction
    }
    updateTime(store.data)
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'move_node') {
    const id = input?.nodeId as string
    const current = node(store, id)
    if (!current) throw new Error('节点不存在')
    if (input?.targetParentId !== undefined && input.targetParentId !== null && typeof input.targetParentId !== 'string') throw new Error('目标父节点无效')
    const targetParentId = (input?.targetParentId as string | null) ?? null
    const targetParent = validateNodeTarget(store, current.kind, targetParentId)
    const descendants = nodeDescendants(store, id)
    if (targetParentId && descendants.some((item) => item.id === targetParentId)) throw new Error('不能将节点移动到自己的后代下面')
    const siblings = store.data.nodes.filter((item) => item.parentId === targetParentId && item.id !== id)
    if (input?.targetOrderIndex !== undefined && !Number.isSafeInteger(input.targetOrderIndex)) throw new Error('目标顺序无效')
    const requested = typeof input?.targetOrderIndex === 'number' ? input.targetOrderIndex : siblings.length
    const targetOrder = Math.max(0, Math.min(requested, siblings.length))
    const oldParentId = current.parentId
    if (oldParentId === targetParentId) {
      siblings.sort((left, right) => left.orderIndex - right.orderIndex)
      siblings.splice(targetOrder, 0, current)
      siblings.forEach((sibling, index) => { sibling.orderIndex = index })
      current.updatedAt = new Date().toISOString()
      updateTime(store.data)
      persist(projectPath, store)
      return store.data as T
    }
    const oldOrder = current.orderIndex
    const oldPath = current.filePath
    for (const sibling of store.data.nodes.filter((item) => item.parentId === oldParentId && item.id !== id && item.orderIndex > oldOrder)) sibling.orderIndex -= 1
    for (const sibling of store.data.nodes.filter((item) => item.parentId === targetParentId && item.id !== id && item.orderIndex >= targetOrder)) sibling.orderIndex += 1
    const newPath = fallbackNodePath(store, current.kind, targetParent, targetOrder)
    current.parentId = targetParentId
    current.orderIndex = targetOrder
    current.filePath = newPath
    current.updatedAt = new Date().toISOString()
    for (const child of descendants.filter((item) => item.id !== id)) child.filePath = replaceNodePath(child.filePath, oldPath, newPath)
    updateTime(store.data)
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'copy_node') {
    const id = input?.nodeId as string
    const current = node(store, id)
    if (!current) throw new Error('节点不存在')
    if (input?.targetParentId !== undefined && input.targetParentId !== null && typeof input.targetParentId !== 'string') throw new Error('目标父节点无效')
    const targetParentId = (input?.targetParentId as string | null) ?? null
    const targetParent = validateNodeTarget(store, current.kind, targetParentId)
    const descendants = nodeDescendants(store, id)
    if (targetParentId && descendants.some((item) => item.id === targetParentId)) throw new Error('不能将节点复制到自己的后代下面')
    const siblings = store.data.nodes.filter((item) => item.parentId === targetParentId)
    const targetOrder = siblings.length
    const targetPath = fallbackNodePath(store, current.kind, targetParent, targetOrder)
    const idMap = new Map(descendants.map((item) => [item.id, uid()]))
    for (const sibling of siblings) sibling.orderIndex += 1
    for (const source of descendants) {
      const copyId = idMap.get(source.id)
      if (!copyId) continue
      const copy: NodeRecord = {
        ...source,
        id: copyId,
        parentId: source.id === current.id ? targetParentId : idMap.get(source.parentId ?? '') ?? null,
        title: source.id === current.id ? (typeof input?.title === 'string' ? input.title.trim() : '') || source.title + ' 副本' : source.title,
        orderIndex: source.id === current.id ? targetOrder : source.orderIndex,
        filePath: replaceNodePath(source.filePath, current.filePath, targetPath),
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }
      store.data.nodes.push(copy)
      if (source.kind !== 'volume') store.documents[copy.id] = store.documents[source.id] ?? ''
    }
    updateTime(store.data)
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'save_document') {
    const id = input?.nodeId as string
    const current = node(store, id)
    if (!current) throw new Error('章节不存在')
    if (isNodeLocked(store.data.nodes, current.id)) throw new Error('正文已锁定，请先解锁')
    if (current.kind === 'volume') throw new Error('只有未删除的章节或小节可以编辑')
    if (typeof input?.content !== 'string') throw new Error('正文内容无效')
    const content = input.content
    const old = store.documents[id] ?? ''
    const now = new Date().toISOString()
    const reason = typeof input?.reason === 'string' && input.reason.trim() ? input.reason : '自动保存'
    const revision: StoredHistory = {
      id: uid(), nodeId: id, nodeTitle: current.title, reason,
      wordCount: countWords(content), createdAt: now, path: 'fallback://history/' + id, content,
    }
    const latest = store.history.find(item => item.nodeId === id)
    if (!['手动保存', '命令面板保存', '右键菜单保存'].includes(reason) && (!latest || (latest.content !== content && (reason !== '自动保存' || Date.now() - Date.parse(latest.createdAt) >= 300_000)))) store.history.unshift(revision)
    if (input?.annotationAnchors) store.annotationTracking[id] = {content,anchors:structuredClone(input.annotationAnchors as import('./types').AnnotationAnchor[])}
    store.documents[id] = content
    store.activities.push({ createdAt: now, deltaWords: countWords(content) - countWords(old) })
    current.updatedAt = now
    updateTime(store.data)
    persist(projectPath, store)
    return { node: current, content, annotationTracking: store.annotationTracking[id], historyCreated: store.history[0]?.id === revision.id } as T
  }
  if (command === 'create_history_snapshot') {
    const current = node(store, input?.nodeId as string)
    if (!current || current.kind === 'volume') throw new Error('章节不存在')
    const content = input?.content as string
    const kind = input?.kind
    const name = String(input?.name ?? '').trim()
    if (typeof content !== 'string' || !['automatic', 'checkpoint', 'named', 'protected'].includes(String(kind))) throw new Error('快照参数无效')
    if (name.length > 100 || (kind === 'named' && !name)) throw new Error('请输入不超过100字的版本名称')
    const reason = kind === 'automatic' ? '自动保存' : kind === 'checkpoint' ? '离开前保存' : kind === 'named' ? '命名版本：' + name : '操作前保护：' + name
    const latest = store.history.find(item => item.nodeId === current.id)
    if (latest?.content === content && (kind !== 'named' || latest.reason === reason)) return undefined as T
    if (latest && kind === 'automatic' && Date.now() - Date.parse(latest.createdAt) < 300_000) return undefined as T
    store.history.unshift({ id: uid(), nodeId: current.id, nodeTitle: current.title, reason, content, wordCount: countWords(content), createdAt: new Date().toISOString(), path: 'fallback://history/' + current.id })
    persist(projectPath, store)
    return undefined as T
  }
  if (command === 'list_history_page') {
    const filter = input?.filter ?? 'all'
    if (!['all', 'named', 'automatic', 'protected'].includes(String(filter))) throw new Error('历史来源筛选无效')
    const all = store.history.filter(item => item.nodeId === input?.nodeId)
    const start = input?.before ? all.findIndex(item => item.id === input.before) + 1 : 0
    if (input?.before && start === 0) return [] as T
    return all.slice(start).filter(item => filter === 'all' || (filter === 'named' ? item.reason.startsWith('命名版本：') : filter === 'automatic' ? item.reason === '自动保存' : item.reason.includes('保护') || item.reason.includes('恢复前'))).slice(0, 101).map(item => ({ id: item.id, nodeId: item.nodeId, nodeTitle: item.nodeTitle, reason: item.reason, wordCount: item.wordCount, createdAt: item.createdAt, path: item.path })) as T
  }
  if (command === 'list_history') return store.history.filter((item) => item.nodeId === input?.nodeId).map((item) => ({ id: item.id, nodeId: item.nodeId, nodeTitle: item.nodeTitle, reason: item.reason, wordCount: item.wordCount, createdAt: item.createdAt, path: item.path })) as T
  if (command === 'read_history') {
    const item = store.history.find((history) => history.id === input?.revisionId)
    if (!item) throw new Error('版本不存在')
    return item.content as T
  }
  if (command === 'restore_history') {
    const item = store.history.find((history) => history.id === input?.revisionId)
    if (!item) throw new Error('版本不存在')
    if (item.nodeId !== input?.expectedNodeId) throw new Error('历史版本不属于当前章节，已取消恢复')
    const current = node(store, item.nodeId)
    if (!current) throw new Error('章节不存在')
    if (isNodeLocked(store.data.nodes, current.id)) throw new Error('正文已锁定，请先解锁')
    if (current.kind === 'volume') throw new Error('只有未删除的章节或小节可以编辑')
    const oldContent = store.documents[item.nodeId] ?? ''
    const now = new Date().toISOString()
    store.history.unshift({
      id: uid(), nodeId: item.nodeId, nodeTitle: current.title, reason: '恢复前自动快照',
      wordCount: countWords(oldContent), createdAt: now, path: 'fallback://history/' + item.nodeId, content: oldContent,
    })
    store.documents[item.nodeId] = item.content
    store.activities.push({ createdAt: now, deltaWords: countWords(item.content) - countWords(oldContent) })
    current.updatedAt = now
    updateTime(store.data)
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'list_recovery') return store.data.recovery as T
  if (command === 'read_recovery') throw new Error('浏览器 fallback 没有未完成恢复文件')
  if (command === 'restore_recovery' || command === 'discard_recovery') return store.data as T
  if (command === 'list_wiki_renames') return store.wikiRenames.filter(operation => operation.targetId === input?.targetId).slice().reverse().slice(0,50) as T
  if (command === 'apply_wiki_rename' || command === 'undo_wiki_rename') {
    const next = structuredClone(store)
    const undo = command === 'undo_wiki_rename' ? next.wikiRenames.find(operation => operation.id === input?.operationId) : undefined
    if (command === 'undo_wiki_rename' && (!undo || undo.undoneBy)) throw new Error('这次改名不存在或已撤销')
    const changes: RenameChanges = structuredClone(undo ? undo.changes : input?.changes as RenameChanges)
    if (undo) {
      for (const change of [...changes.documents,...changes.entities]) [change.before,change.after] = [change.after,change.before]
    }
    const targetId = undo?.targetId ?? String(input?.targetId)
    const target = changes.entities.find(change => change.id === targetId)
    if (!target || target.before.title === target.after.title) throw new Error('改名目标或名称无效')
    if (!target.after.title.trim() || target.after.title.includes('[') || target.after.title.includes(']') || /[\r\n]/u.test(target.after.title)) throw new Error('新名称无效')
    const key = (title: string) => title.trim().toLocaleLowerCase()
    if (!undo && next.data.entities.some(entity => entity.id !== targetId && key(entity.title) === key(target.after.title))) throw new Error('目标名称已被其他资料使用')
    if (!undo && (changes.documents.length || changes.entities.some(entity => entity.id !== targetId)) && next.data.entities.some(entity => entity.id !== targetId && key(entity.title) === key(target.before.title))) throw new Error('原名称存在同名资料，请重新预览')
    const now = new Date().toISOString(), operationId = uid(), ids = new Set<string>()
    const label = undo ? '撤销：'+undo.label : 'Wiki改名：'+target.before.title+' → '+target.after.title
    for (const change of changes.documents) {
      const current = node(next,change.id)
      if (ids.has('node:'+change.id) || !current || current.kind === 'volume' || isNodeLocked(next.data.nodes,current.id) || next.documents[change.id] !== change.before) throw new Error('正文已变化或不可修改，请重新预览')
      ids.add('node:'+change.id)
      next.history.unshift({id:uid(),nodeId:current.id,nodeTitle:current.title,reason:label+'之前',wordCount:countWords(change.before),createdAt:now,path:'fallback://history/'+current.id,content:change.before})
      next.documents[change.id] = change.after; current.updatedAt = now
    }
    for (const change of changes.entities) {
      const current = entity(next,change.id)
      if (ids.has('entity:'+change.id) || !current || !sameEntityState(entityState(current),change.before)) throw new Error('资料已变化，请重新预览')
      if (current.id !== targetId && change.before.title !== change.after.title) throw new Error('只能修改目标资料的名称')
      ids.add('entity:'+change.id)
      recordEntityVersion(next,current,label+'之前')
      Object.assign(current,change.after,{updatedAt:now});recordEntityVersion(next,current,label)
    }
    if (undo) undo.undoneBy = operationId
    else next.wikiRenames.push({id:operationId,targetId,label,createdAt:now,undoneBy:null,changes})
    updateTime(next.data);persist(projectPath,next)
    return {data:next.data,operationId} as T
  }
  if (command === 'confirm_chapter_memory') {
    const current=entity(store,String(input?.entityId))
    if(!current||current.kind!=='chapter-memory'||!sameEntityState(entityState(current),input?.expected as EntityState))throw new Error('章节记忆已变化，请重新审阅')
    const chapter=node(store,String(current.content.chapterId)),source=current.content.sourceText
    if(!chapter||chapter.kind==='volume'||typeof source!=='string'||store.documents[chapter.id]!==source)throw new Error('来源正文已变化，请重新核对')
    const sources=current.content.sources as Array<{field:string;from:number;to:number;quote:string}>
    if(!Array.isArray(sources)||!sources.length||sources.some(item=>!Number.isInteger(item.from)||!Number.isInteger(item.to)||item.from<0||item.to<=item.from||item.to>source.length||source.slice(item.from,item.to)!==item.quote||!['summary','events','knowledge','changes','planted','resolved','next'].includes(item.field)))throw new Error('请添加与原文一致的来源段落')
    recordEntityVersion(store,current,'确认前');current.content={...current.content,status:'confirmed',confirmedAt:new Date().toISOString()};current.updatedAt=new Date().toISOString();recordEntityVersion(store,current,'作者确认章节记忆');updateTime(store.data);persist(projectPath,store);return store.data as T
  }
  if (command === 'list_entity_history') {
    const versions = store.entityHistory.filter(version => version.entityId === input?.entityId).slice().reverse()
    const cursor = input?.beforeId ? versions.findIndex(version => version.id === input.beforeId) : -1
    if (input?.beforeId && cursor < 0) throw new Error('资料历史分页位置无效')
    return versions.slice(cursor + 1, cursor + 51) as T
  }
  if (command === 'name_entity_version') {
    const current = entity(store, String(input?.entityId))
    if (!current) throw new Error('资料不存在或已删除')
    const name = String(input?.name ?? '').trim()
    if (!name || [...name].length > 120) throw new Error('版本名称需为1至120个字符')
    if (!sameEntityState(entityState(current), input?.expected as EntityState)) throw new Error('资料已变化，请刷新后再命名版本')
    recordEntityVersion(store, current, '命名版本：' + name, true)
    persist(projectPath, store)
    return undefined as T
  }
  if (command === 'restore_entity_version') {
    const current = entity(store, String(input?.entityId))
    const version = store.entityHistory.find(version => version.entityId === input?.entityId && version.id === input?.versionId)
    if (!current || !version || version.kind !== current.kind) throw new Error('找不到当前资料的历史版本')
    if (!sameEntityState(entityState(current), input?.expected as EntityState)) throw new Error('资料已变化，请重新查看差异后再操作')
    const restored = structuredClone(input?.fields ? entityState(current) : version.state)
    if (input?.fields) {
      const fields = input.fields as string[]
      if (!fields.length) throw new Error('请选择要恢复的字段')
      for (const field of fields) {
        if (field === 'title') restored.title = version.state.title
        else if (field === 'tags') restored.tags = [...version.state.tags]
        else if (field.startsWith('content.') && field.length > 8) {
          const key = field.slice(8)
          if (Object.hasOwn(version.state.content, key)) Object.defineProperty(restored.content, key, {value: structuredClone(version.state.content[key]), writable:true, configurable:true, enumerable:true})
          else delete restored.content[key]
        } else throw new Error('恢复字段无效')
      }
    }
    if (!restored.title.trim()) throw new Error('条目名称不能为空')
    recordEntityVersion(store, current, '修改前')
    Object.assign(current, restored, { updatedAt: new Date().toISOString() })
    recordEntityVersion(store, current, '恢复资料版本')
    updateTime(store.data); persist(projectPath, store)
    return store.data as T
  }
  if (command === 'upsert_entity' || command === 'upsert_entity_checked') {
    const entityInput = input as unknown as EntityInput
    const title = typeof entityInput.title === 'string' ? entityInput.title.trim() : ''
    if (!title) throw new Error('条目名称不能为空')
    if (!ENTITY_KINDS.has(entityInput.kind)) throw new Error('资料类型无效')
    if (!Array.isArray(entityInput.tags) || entityInput.tags.some((tag) => typeof tag !== 'string')) throw new Error('标签格式无效')
    if (entityInput.content === undefined) throw new Error('资料内容格式无效')
    const existing = entityInput.id ? entity(store, entityInput.id) : undefined
    if (!existing && entityInput.id && Object.values(store.trashSnapshots).some((snapshot) => snapshot.entities.some((item) => item.id === entityInput.id))) {
      throw new Error('回收站中的资料不能直接编辑，请先恢复')
    }
    if (args.expected && (!existing || !sameEntityState(entityState(existing), args.expected as EntityState))) throw new Error('资料已变化，请重新查看差异后再操作')
    if (existing && existing.kind !== entityInput.kind) throw new Error('资料类型不能在编辑时修改')
    if (existing) recordEntityVersion(store, existing, '修改前')
    const current: EntityRecord = existing ?? {
      id: entityInput.id ?? uid(), kind: entityInput.kind, title,
      content: {}, tags: [], filePath: entityInput.kind + '/' + uid() + '.md',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }
    current.kind = entityInput.kind
    current.title = title
    current.content = entityInput.content
    current.tags = entityInput.tags
    current.updatedAt = new Date().toISOString()
    if (!existing) store.data.entities.push(current)
    recordEntityVersion(store, current, '资料保存')
    updateTime(store.data)
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'list_entities') {
    const kind = (args.kind ?? input?.kind) as string | undefined
    return store.data.entities.filter((item) => !kind || item.kind === kind) as T
  }
  if (command === 'delete_entity') {
    const current = entity(store, input?.nodeId as string)
    if (!current) throw new Error('资料条目不存在')
    const trashId = uid()
    store.data.entities = store.data.entities.filter((item) => item.id !== current.id)
    store.trash.push({ id: trashId, refId: current.id, refKind: 'entity', title: current.title, originalPath: current.filePath, trashPath: 'fallback://trash', deletedAt: new Date().toISOString() })
    store.trashSnapshots[trashId] = { nodes: [], documents: {}, entities: [current] }
    updateTime(store.data)
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'delete_node') {
    const id = input?.nodeId as string
    const current = node(store, id)
    if (!current) throw new Error('节点不存在')
    const descendants = nodeDescendants(store, id)
    const descendantIds = new Set(descendants.map((item) => item.id))
    const trashId = uid()
    const documents = Object.fromEntries(descendants.filter((item) => item.kind !== 'volume').map((item) => [item.id, store.documents[item.id] ?? '']))
    store.data.nodes = store.data.nodes.filter((item) => !descendantIds.has(item.id))
    for (const descendant of descendants) delete store.documents[descendant.id]
    store.trash.push({ id: trashId, refId: id, refKind: 'node', title: current.title, originalPath: current.filePath, trashPath: 'fallback://trash', deletedAt: new Date().toISOString() })
    store.trashSnapshots[trashId] = { nodes: descendants, documents, entities: [] }
    updateTime(store.data)
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'list_trash') return store.trash as T
  if (command === 'empty_trash') {
    store.trash = []
    store.trashSnapshots = {}
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'restore_trash') {
    const trash = store.trash.find((item) => item.id === input?.nodeId)
    if (!trash) throw new Error('回收站项目不存在')
    restoreTrashSnapshot(store, trash)
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'permanent_delete') {
    if (!store.trash.some((item) => item.id === input?.nodeId)) throw new Error('回收站项目不存在')
    store.trash = store.trash.filter((item) => item.id !== input?.nodeId)
    delete store.trashSnapshots[input?.nodeId as string]
    persist(projectPath, store)
    return store.data as T
  }
  if (command === 'search_project' || command === 'search_project_page') {
    const search = args.input as SearchInput
    if (!search || typeof search.query !== 'string') throw new Error('搜索内容无效')
    const query = search.query.trim()
    const normalizedQuery = query.toLocaleLowerCase()
    const prefix = search.volumePath?.trim() ? search.volumePath.replace(/\\/gu, '/').replace(/\/+$/u, '') + '/' : null
    const volumeMatches = (path: string) => !prefix || path.replace(/\\/gu, '/').startsWith(prefix)
    const textMatches = (title: string, content: string) => {
      return query && [title, content].some(value => search.caseSensitive ? value.includes(query) : value.toLocaleLowerCase().includes(normalizedQuery))
    }
    const tagQuery = search.tag?.trim() ?? ''
    const tagMatches = (item: EntityRecord) => !tagQuery || item.tags.some(tag => search.caseSensitive ? tag.includes(tagQuery) : tag.toLocaleLowerCase().includes(tagQuery.toLocaleLowerCase()))
    const results: SearchResult[] = []
    for (const item of store.data.nodes.filter((candidate) => candidate.kind !== 'volume')) {
      const content = store.documents[item.id] ?? ''
      const currentOnly = search.scope === 'current' && search.nodeId !== item.id
      if (!currentOnly && !tagQuery && (!search.kind || search.kind === 'manuscript' || search.kind === item.kind) && volumeMatches(item.filePath) && textMatches(item.title, content)) {
        results.push({ id: item.id, kind: item.kind, title: item.title, path: item.filePath, snippet: content.slice(0, 160) })
      }
    }
    for (const item of store.data.entities) {
      const content = JSON.stringify(item.content)
      const currentOnly = search.scope === 'current'
      if (!currentOnly && (!search.kind || search.kind === item.kind) && volumeMatches(item.filePath) && tagMatches(item) && textMatches(item.title, content)) {
        results.push({ id: item.id, kind: item.kind, title: item.title, path: item.filePath, snippet: content.slice(0, 160) })
      }
    }
    if (command === 'search_project') return results.slice(0, 100) as T
    const offset = Number(args.offset ?? 0)
    return { results: results.slice(offset, offset + 100), hasMore: results.length > offset + 100 } as T
  }
  if (command === 'check_consistency') return analyzeConsistency(store.data, store.documents) as T
  if (command === 'open_attachment') {
    const current = entity(store, input?.nodeId as string)
    if (!current || current.kind !== 'attachment') throw new Error('附件不存在')
    return ('fallback://' + current.filePath) as T
  }
  if (command === 'ai_complete') {
    const aiInput = args.input as { model?: string; prompt: string }
    const excerpt = aiInput.prompt.trim().slice(0, 900)
    return { model: 'novelforge-local', content: `【本地辅助草稿】\n\n当前浏览器开发模式没有连接远程 Provider。以下内容根据已选上下文生成了可继续编辑的提示草稿：\n\n${excerpt}\n\n请在上方补充你的写作意图，再将这份草稿改写成正文。` } as T
  }
  if (command === 'get_statistics') {
    let total = 0
    for (const content of Object.values(store.documents)) total += countWords(content)
    const now = new Date()
    const dayKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    const today = dayKey(now)
    const offsetKey = (offset: number) => {
      const date = new Date(now)
      date.setDate(now.getDate() - offset)
      return dayKey(date)
    }
    const dailyTotals = new Map<string, number>()
    for (const item of store.activities) {
      const key = dayKey(new Date(item.createdAt))
      dailyTotals.set(key, (dailyTotals.get(key) ?? 0) + Math.max(0, item.deltaWords))
    }
    const todayWords = dailyTotals.get(today) ?? 0
    const yesterdayWords = dailyTotals.get(offsetKey(1)) ?? 0
    const sumSince = (days: number) => Array.from({ length: days }, (_, offset) => dailyTotals.get(offsetKey(offset)) ?? 0).reduce((sum, words) => sum + words, 0)
    const daily = Array.from({ length: 30 }, (_, index) => {
      const date = new Date(now)
      date.setDate(now.getDate() - (29 - index))
      const key = dayKey(date)
      return { date: key, words: dailyTotals.get(key) ?? 0 }
    })
    const chapterStats = store.data.nodes.filter((item) => item.kind === 'chapter').map((item) => ({
      id: item.id, title: item.title, words: countWords(store.documents[item.id] ?? ''), updatedAt: item.updatedAt,
    })).sort((left, right) => right.words - left.words || left.title.localeCompare(right.title, 'zh-CN'))
    const activeDates = Array.from(dailyTotals.entries()).filter(([, words]) => words > 0).map(([date]) => date).sort()
    const averageDailyWords = activeDates.length ? Math.floor(Array.from(dailyTotals.values()).reduce((sum, words) => sum + words, 0) / activeDates.length) : 0
    let writingStreak = 0
    const cursor = new Date(now)
    while (dailyTotals.get(dayKey(cursor)) && (dailyTotals.get(dayKey(cursor)) ?? 0) > 0) {
      writingStreak += 1
      cursor.setDate(cursor.getDate() - 1)
    }
    let longestWritingStreak = 0
    let run = 0
    let previousDate = ''
    for (const date of activeDates) {
      const currentDate = new Date(date + 'T00:00:00')
      const previous = previousDate ? new Date(previousDate + 'T00:00:00') : undefined
      if (previous && Math.round((currentDate.getTime() - previous.getTime()) / 86400000) === 1) run += 1
      else run = 1
      longestWritingStreak = Math.max(longestWritingStreak, run)
      previousDate = date
    }
    const currentNodeId = (args.input as { currentNodeId?: string } | undefined)?.currentNodeId
    const currentNode = currentNodeId ? node(store, currentNodeId) : undefined
    const currentChapterWords = currentNode?.kind === 'chapter' ? countWords(store.documents[currentNode.id] ?? '') : 0
    let currentVolumeId: string | undefined
    let parentId = currentNode?.parentId
    while (parentId) {
      const parent = node(store, parentId)
      if (!parent) break
      if (parent.kind === 'volume') { currentVolumeId = parent.id; break }
      parentId = parent.parentId
    }
    const currentVolumeWords = currentVolumeId ? store.data.nodes.filter((item) => {
      if (item.kind === 'volume') return false
      let candidate = item.parentId
      while (candidate) {
        if (candidate === currentVolumeId) return true
        candidate = node(store, candidate)?.parentId ?? null
      }
      return false
    }).reduce((sum, item) => sum + countWords(store.documents[item.id] ?? ''), 0) : 0
    return {
      totalWords: total, currentVolumeWords, currentChapterWords, todayWords, yesterdayWords, weekWords: sumSince(7), monthWords: sumSince(30),
      chapterCount: store.data.nodes.filter((item) => item.kind === 'chapter').length,
      targetWords: store.data.project.targetWords, writingStreak, averageDailyWords, longestWritingStreak, daily, chapterStats,
    } as T
  }
  if (command === 'export_preflight') return fallbackExportPreflight(store, args.input as ExportInput) as T
  if (command === 'export_project') {
    const exportInput = args.input as ExportInput
    if (exportInput.format !== 'markdown' && exportInput.format !== 'txt' && exportInput.format !== 'html') {
      throw new Error('浏览器开发模式暂不生成 DOCX、EPUB 或 PDF，请使用桌面版导出。')
    }
    void exportText(store, exportInput.format, exportInput)
    return ('browser://exports/' + store.data.project.title + '.' + exportInput.format) as T
  }
  if (command === 'read_logs') return '' as T
  if (command === 'update_project') {
    const update = input as unknown as ProjectInput
    const title = typeof update?.title === 'string' ? update.title.trim() : ''
    if (!title) throw new Error('作品名不能为空')
    if (!Number.isSafeInteger(update?.targetWords) || update.targetWords < 0) throw new Error('目标字数无效')
    store.data.project.title = title
    store.data.project.author = typeof update.author === 'string' ? update.author.trim() : ''
    store.data.project.description = typeof update.description === 'string' ? update.description.trim() : ''
    store.data.project.genre = typeof update.genre === 'string' ? update.genre.trim() : ''
    store.data.project.targetWords = update.targetWords
    updateTime(store.data)
    persist(projectPath, store)
    return store.data as T
  }
  throw new Error('开发模式暂不支持命令：' + command)
}
