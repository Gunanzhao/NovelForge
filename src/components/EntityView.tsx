import { WikiRenamePanel } from './WikiRenamePanel'
import { EntityHistoryPanel } from './EntityHistoryPanel'
import { relatedRecords } from '../lib/related-records'
import { useUnsavedDraft } from '../hooks/useUnsavedDraft'
import { markDraftSaved, setDraftSaving } from '../lib/draft-guard'
import { Disclosure } from './Disclosure'
import { useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from 'react'
import { Copy, Plus, Save, Search, Trash2 } from 'lucide-react'
import { ENTITY_FIELDS, ENTITY_LABELS } from '../lib/types'
import type { EntityDraft, EntityKind, SearchResult } from '../lib/types'
import { searchEntity } from '../lib/entity-search'
import { getObjectString } from '../lib/utils'
import { projectApi } from '../lib/api'
import { captureProjectSession, isCurrentProjectSession, useAppStore } from '../stores/app-store'
import type { ContextMenuItem } from '../lib/context-menu'
import { writeClipboardText } from '../lib/clipboard'
import { RecordSaveStatus, Button, Field, TextInput } from './ui'
import { useContextMenu } from './ContextMenu'
import { CharacterAppearancePanel } from './CharacterAppearance'

function blankDraft(kind: EntityKind): EntityDraft {
  return { title: '', tags: '', fields: Object.fromEntries(ENTITY_FIELDS[kind].map((field) => [field.key, ''])) }
}

function locationDepth(entity: { content: Record<string, unknown> }, locations: Array<{ id: string; content: Record<string, unknown> }>) {
  const byId = new Map(locations.map((item) => [item.id, item]))
  let depth = 0
  let parentId = locationParentId(entity)
  const seen = new Set<string>()
  while (parentId && !seen.has(parentId)) {
    seen.add(parentId)
    const parent = byId.get(parentId)
    if (!parent) break
    depth += 1
    parentId = locationParentId(parent)
  }
  return depth
}

function locationParentId(entity: { content: Record<string, unknown> }) {
  const value = entity.content.parentId ?? entity.content.parent
  return typeof value === 'string' ? value : ''
}

function isLocationDescendant(candidateId: string, ancestorId: string, locations: Array<{ id: string; content: Record<string, unknown> }>) {
  const byId = new Map(locations.map((item) => [item.id, item]))
  let current = byId.get(candidateId)
  const seen = new Set<string>()
  while (current && !seen.has(current.id)) {
    seen.add(current.id)
    const parentId = locationParentId(current)
    if (!parentId) return false
    if (parentId === ancestorId) return true
    current = byId.get(parentId)
  }
  return false
}

function sortLocations<T extends { id: string; title: string; content: Record<string, unknown> }>(locations: T[]) {
  const byId = new Map(locations.map((location) => [location.id, location]))
  const children = new Map<string, T[]>()
  const roots: T[] = []
  for (const location of locations) {
    const parentId = locationParentId(location)
    if (parentId && byId.has(parentId)) {
      const siblings = children.get(parentId) ?? []
      siblings.push(location)
      children.set(parentId, siblings)
    } else {
      roots.push(location)
    }
  }
  const compare = (left: T, right: T) => left.title.localeCompare(right.title, 'zh-CN')
  roots.sort(compare)
  for (const siblings of children.values()) siblings.sort(compare)
  const result: T[] = []
  const visiting = new Set<string>()
  const visit = (location: T) => {
    if (visiting.has(location.id)) return
    visiting.add(location.id)
    result.push(location)
    for (const child of children.get(location.id) ?? []) visit(child)
    visiting.delete(location.id)
  }
  roots.forEach(visit)
  locations.filter((location) => !result.some((item) => item.id === location.id)).sort(compare).forEach(visit)
  return result
}

export function EntityView({ kind }: { kind: EntityKind }) {
  const data = useAppStore((state) => state.data)
  const projectPath = useAppStore((state) => state.projectPath)
  const selectedEntityId = useAppStore((state) => state.selectedEntityId)
  const selectEntity = useAppStore((state) => state.selectEntity)
  const saveEntity = useAppStore((state) => state.saveEntity)
  const deleteEntity = useAppStore((state) => state.deleteEntity)
  const setError = useAppStore((state) => state.setError)
  const { openContextMenu } = useContextMenu()
  const [draft, setDraft] = useState<EntityDraft>(() => blankDraft(kind))
  const [filter, setFilter] = useState('')
  const [searchContent, setSearchContent] = useState(false)
  const [sortMode, setSortMode] = useState<'created' | 'title' | 'updated'>('created')
  const [customFields, setCustomFields] = useState<Array<{ key: string; value: string }>>([])
  const [baseline, setBaseline] = useState(() => JSON.stringify({ draft: blankDraft(kind), customFields: [] }))
  const draftId = 'entity:' + projectPath + ':' + kind
  const dirty = JSON.stringify({ draft, customFields }) !== baseline
  useUnsavedDraft(draftId, ENTITY_LABELS[kind] + '资料', dirty, submit, () => { const saved = JSON.parse(baseline) as { draft: EntityDraft; customFields: Array<{ key: string; value: string }> }; setDraft(saved.draft); setCustomFields(saved.customFields) }, { targetId: kind + ':' + (selectedEntityId ?? 'new'), payload: { draft, customFields } })
  const [busy, setBusy] = useState(false)
  const saving = useRef(false)
  const newEntityId = useRef<string | null>(null)
  useEffect(() => { newEntityId.current = null }, [kind, selectedEntityId, projectPath])
  const [references, setReferences] = useState<SearchResult[]>([])
  const [referencesBusy, setReferencesBusy] = useState(false)
  const [referencesError, setReferencesError] = useState('')
  const [referencesAttempt, setReferencesAttempt] = useState(0)
  const manuscript = useAppStore(state => state.document)
  const entities = useMemo(() => data?.entities.filter((entity) => entity.kind === kind) ?? [], [data?.entities, kind])
  const selected = entities.find((entity) => entity.id === selectedEntityId)
  const locationEntities = useMemo(() => (data?.entities ?? []).filter((entity) => entity.kind === 'location'), [data?.entities])

  useEffect(() => {
    let cancelled = false
    if (!projectPath || !selected || selected.kind === 'attachment') {
      setReferences([])
      setReferencesBusy(false)
      return () => { cancelled = true }
    }
    setReferencesBusy(true); setReferencesError('')
    void projectApi.search({
      projectPath,
      query: '[[' + selected.title + ']]',
      kind: 'manuscript',
      scope: 'project',
    }).then((results) => {
      if (!cancelled) setReferences(results.filter((result) => result.kind === 'chapter' || result.kind === 'section'))
    }).catch((error) => {
      if (!cancelled) { setReferences([]); setReferencesError(String(error)) }
    }).finally(() => {
      if (!cancelled) setReferencesBusy(false)
    })
    return () => { cancelled = true }
  }, [projectPath, selected, referencesAttempt])

  useEffect(() => {
    const next = blankDraft(kind)
    if (selected) {
      next.title = selected.title
      next.tags = selected.tags.join(', ')
      for (const field of ENTITY_FIELDS[kind]) {
        next.fields[field.key] = field.key === 'parentId'
          ? getObjectString(selected.content.parentId ?? selected.content.parent)
          : getObjectString(selected.content[field.key])
      }
    }
    setDraft(next)
    const builtInKeys = new Set(ENTITY_FIELDS[kind].map((field) => field.key))
    if (kind === 'location') builtInKeys.add('parent')
    const nextCustomFields = selected
      ? Object.entries(selected.content)
        .filter(([key]) => !builtInKeys.has(key))
        .map(([key, value]) => ({ key, value: getObjectString(value) }))
      : []
    setCustomFields(nextCustomFields)
    setBaseline(JSON.stringify({ draft: next, customFields: nextCustomFields }))
  }, [kind, selectedEntityId, selected])

  const searchHits = useMemo(() => new Map(entities.map(entity => [entity.id, searchEntity(entity, filter, searchContent)])), [entities, filter, searchContent])
  const visibleEntities = useMemo(() => {
    const query = filter.trim().toLocaleLowerCase()
    const filtered = query ? entities.filter(entity => searchHits.get(entity.id)) : entities
    const sorted = filtered.slice()
    if (kind === 'location' && sortMode === 'created') {
      return sortLocations(sorted)
    } else if (sortMode === 'title') {
      sorted.sort((left, right) => left.title.localeCompare(right.title, 'zh-CN'))
    } else if (sortMode === 'updated') {
      sorted.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
    }
    return sorted
  }, [entities, filter, kind, sortMode, searchHits])

  if (!data || !projectPath) return null
  function renderField(field: (typeof ENTITY_FIELDS)[EntityKind][number]) { return <Field key={field.key} label={field.label}>{kind === 'location' && field.key === 'parentId' ? <select className="select-input" value={draft.fields[field.key] ?? ''} onChange={(event) => updateField(field.key, event.target.value)}><option value="">无（顶层地点）</option>{locationEntities.filter((location) => location.id !== selected?.id && !isLocationDescendant(location.id, selected?.id ?? '', locationEntities)).sort((left, right) => locationDepth(left, locationEntities) - locationDepth(right, locationEntities) || left.title.localeCompare(right.title, 'zh-CN')).map((location) => <option key={location.id} value={location.id}>{'　'.repeat(locationDepth(location, locationEntities)) + location.title}</option>)}</select> : field.multiline ? <textarea className="text-area" value={draft.fields[field.key] ?? ''} onChange={(event) => updateField(field.key, event.target.value)} placeholder={'记录' + field.label + '…'} /> : <TextInput value={draft.fields[field.key] ?? ''} onChange={(event) => updateField(field.key, event.target.value)} placeholder={'填写' + field.label} />}</Field> }
  const currentProjectPath = projectPath

  function updateField(key: string, value: string) {
    setDraft((current) => ({ ...current, fields: { ...current.fields, [key]: value } }))
  }

  function updateCustomField(index: number, key: 'key' | 'value', value: string) {
    setCustomFields((current) => current.map((field, fieldIndex) => fieldIndex === index ? { ...field, [key]: value } : field))
  }

  async function submit() {
    if (!draft.title.trim() || saving.current) return false
    saving.current = true
    setDraftSaving(draftId, true)
    const session = captureProjectSession()
    const view = useAppStore.getState().activeView
    const id = selected?.id ?? (newEntityId.current ??= crypto.randomUUID())
    setBusy(true)
    try {
      const fixedKeys = new Set(ENTITY_FIELDS[kind].map((field) => field.key))
      const customContent = Object.fromEntries(customFields
        .map((field) => ({ key: field.key.trim(), value: field.value }))
        .filter((field) => field.key && !fixedKeys.has(field.key) && !(kind === 'location' && field.key === 'parent') && field.value.trim() !== '')
        .map((field) => [field.key, field.value]))
      await saveEntity({
        projectPath: currentProjectPath, kind, id, title: draft.title.trim(),
        content: {
          ...Object.fromEntries(Object.entries(draft.fields).filter(([, value]) => value.trim() !== '')),
          ...customContent,
          ...(selected && (kind === 'chapter-checklist' || kind === 'checklist-template') &&
            draft.fields.items === getObjectString(selected.content.items)
            ? { items: selected.content.items } : {}),
        },
        tags: draft.tags.split(/[,，]/u).map((tag) => tag.trim()).filter(Boolean),
      })
      setBaseline(JSON.stringify({ draft, customFields })); markDraftSaved(draftId)
      setDraftSaving(draftId, false)
      const current = useAppStore.getState()
      if (isCurrentProjectSession(session) && current.activeView === view && current.selectedEntityId === selectedEntityId) selectEntity(kind, id)
      return true
    } catch (error) { if (isCurrentProjectSession(session)) setError(error); return false } finally { setDraftSaving(draftId, false); saving.current = false; setBusy(false) }
  }

  async function remove() {
    if (!selected || !window.confirm('将“' + selected.title + '”移入回收站？')) return
    await deleteEntity(selected.id)
  }

  function openEntityMenu(event: ReactMouseEvent<HTMLButtonElement>, entity: typeof entities[number]) {
    const location = (kind === 'character' || kind === 'location' || kind === 'world' ? 'entity.' + kind : 'workspace') as 'entity.character' | 'entity.location' | 'entity.world' | 'workspace'
    const items: ContextMenuItem[] = [
      { type: 'item', id: 'entity-open', label: '打开／编辑', onSelect: () => selectEntity(kind, entity.id) },
      { type: 'item', id: 'entity-new', label: '新建同类资料', icon: Plus, onSelect: () => selectEntity(kind, null) },
      { type: 'item', id: 'entity-copy-wiki', label: '复制 Wiki 链接', icon: Copy, onSelect: async () => { if (!await writeClipboardText('[[' + entity.title + ']]')) setError('无法访问系统剪贴板，请改用 Ctrl+C。') } },
      { type: 'item', id: 'entity-copy-path', label: '复制 Markdown 路径', icon: Copy, onSelect: async () => { if (!await writeClipboardText(entity.filePath)) setError('无法访问系统剪贴板，请改用 Ctrl+C。') } },
      { type: 'separator' },
      { type: 'item', id: 'entity-trash', label: '移入回收站', icon: Trash2, tone: 'danger', onSelect: async () => { if (window.confirm('将“' + entity.title + '”移入回收站？')) await deleteEntity(entity.id) } },
    ]
    if (kind === 'character') {
      items.splice(1, 0, { type: 'item', id: 'character-appearance', label: '查看出场统计', onSelect: () => { selectEntity('character', entity.id); useAppStore.getState().setView('character-statistics') } })
    }
    openContextMenu(event, { title: entity.title, location, payload: { location, projectPath: currentProjectPath, entityId: entity.id, entityKind: kind }, items, trigger: event.currentTarget })
  }

  return <div className="entity-view">
    <div className="entity-layout">
      <aside className="entity-list-pane">
        <div className="entity-list-head"><div className="panel-title"><h2>{ENTITY_LABELS[kind]}</h2><Button onClick={() => selectEntity(kind, null)}><Plus size={14} />新建</Button></div><div className="entity-filter"><Search size={14} color="var(--faint)" style={{ marginTop: 8, flex: '0 0 auto' }} /><TextInput value={filter} onChange={(event) => setFilter(event.target.value)} aria-label={'搜索' + ENTITY_LABELS[kind]} placeholder={'搜索' + ENTITY_LABELS[kind] + '名称、别名或标签'} /></div><label className="entity-search-content"><input type="checkbox" checked={searchContent} onChange={event => setSearchContent(event.target.checked)} />搜索设定正文</label>{filter.trim() && <p className="entity-search-count" role="status">找到 {visibleEntities.length} 条资料{searchContent ? ' · 含设定和自定义字段' : ' · 名称、别名、标签'}</p>}<select className="select-input entity-sort" value={sortMode} onChange={(event) => setSortMode(event.target.value as 'created' | 'title' | 'updated')} aria-label="资料排序"><option value="created">{kind === 'location' ? '按层级' : '默认顺序'}</option><option value="title">按名称</option><option value="updated">按最近更新</option></select></div>
        <div className="entity-list">{visibleEntities.length ? visibleEntities.map((entity) => <button className={'entity-list-item' + (entity.id === selectedEntityId ? ' active' : '')} style={kind === 'location' ? { paddingLeft: String(10 + locationDepth(entity, locationEntities) * 16) + 'px' } : undefined} key={entity.id} onClick={() => selectEntity(kind, entity.id)} onContextMenu={(event) => openEntityMenu(event, entity)}><strong>{entity.title}</strong><span>{entity.tags.length ? entity.tags.join(' · ') : '未添加标签'}</span>{searchHits.get(entity.id) && (() => { const hit = searchHits.get(entity.id)!; return <span className="entity-search-hit"><b>{hit.field}：</b>{hit.excerpt.slice(0, hit.from)}<mark>{hit.excerpt.slice(hit.from, hit.to)}</mark>{hit.excerpt.slice(hit.to)}</span> })()}</button>) : <div className="tree-muted">{filter.trim() ? searchContent ? '没有匹配的资料，试试其他关键词。' : '没有匹配的名称、别名或标签。可勾选“搜索设定正文”扩大范围。' : '还没有' + ENTITY_LABELS[kind] + '，点击“新建”开始建立资料。'}</div>}</div>
      </aside>
      <section className="entity-editor">
        <div className="archive-editor-detail">
        {selected || selectedEntityId === null ? <><div className="entity-editor-header"><div><p className="eyebrow">{ENTITY_LABELS[kind].toUpperCase()} ARCHIVE</p><h1>{selected ? selected.title : '新建' + ENTITY_LABELS[kind]}</h1><p>{selected ? '完善设定、查看关联，随时回到正文继续写作。' : '字段可以随时补充；先保存一个名字也可以。'}</p></div><div className="view-actions">{manuscript && <Button variant="outline" onClick={() => void useAppStore.getState().selectNode(manuscript.node.id)}>返回正文 · {manuscript.node.title}</Button>}{selected ? <Button variant="outline" onClick={() => void writeClipboardText('[[' + selected.title + ']]').then(ok => { if (!ok) setError('复制失败，请重试') })}><Copy size={14} />复制 Wiki 链接</Button> : null}</div></div>
          <div className="entity-actions entity-save-bar"><RecordSaveStatus updatedAt={selected?.updatedAt} busy={busy} /><Button onClick={() => void submit()} disabled={busy || !draft.title.trim()}><Save size={15} />{busy ? '保存中…' : '保存资料'}</Button>{selected ? <Button variant="danger" onClick={() => void remove()}><Trash2 size={14} />移入回收站</Button> : null}</div><div className="entity-form" inert={busy}><Field label="名称"><TextInput autoFocus={!selected} value={draft.title} onChange={(event) => setDraft((current) => ({ ...current, title: event.target.value }))} placeholder={'输入' + ENTITY_LABELS[kind] + '名称'} /></Field><Field label="标签" hint="使用逗号分隔，例如：主角、北境、待确认"><TextInput value={draft.tags} onChange={(event) => setDraft((current) => ({ ...current, tags: event.target.value }))} placeholder="添加标签" /></Field><div className="entity-field-group"><h3>基本信息</h3><div className="entity-basic-grid">{ENTITY_FIELDS[kind].filter(field => !field.multiline && !['avatar','image','birthday','firstAppearance'].includes(field.key)).map(renderField)}</div></div>
<Disclosure title="详细设定" storageKey={'entity:details:' + kind} defaultOpen className="entity-field-group">{ENTITY_FIELDS[kind].filter(field => field.multiline && !['notes','secret','habit'].includes(field.key)).map(renderField)}</Disclosure>
<Disclosure title="补充信息" storageKey={'entity:extra:' + kind} className="entity-field-group">{ENTITY_FIELDS[kind].filter(field => ['avatar','image','birthday','firstAppearance','notes','secret','habit'].includes(field.key)).map(renderField)}</Disclosure><Disclosure title="自定义字段" storageKey={'entity:custom:' + kind} className="custom-fields-panel"><div className="panel-title"><Button variant="ghost" onClick={() => setCustomFields((current) => [...current, { key: '', value: '' }])}><Plus size={13} />添加字段</Button></div>{customFields.map((field, index) => <div className="custom-field-row" key={String(index)}><TextInput value={field.key} onChange={(event) => updateCustomField(index, 'key', event.target.value)} placeholder="字段名" aria-label="自定义字段名" /><TextInput value={field.value} onChange={(event) => updateCustomField(index, 'value', event.target.value)} placeholder="字段值" aria-label="自定义字段值" /><Button variant="ghost" onClick={() => setCustomFields((current) => current.filter((_, fieldIndex) => fieldIndex !== index))} aria-label="删除自定义字段">×</Button></div>)}<span className="field-hint">可添加专用字段之外的设定；字段名不能覆盖内置字段。</span></Disclosure>{selected && kind !== 'attachment' ? <div className="entity-reference-panel"><div className="panel-title"><h3>正文反向引用</h3><span>{referencesBusy ? '查询中…' : references.length + ' 个章节'}</span></div>{referencesError && <p role="alert">引用查询失败：{referencesError}<Button variant="outline" onClick={() => setReferencesAttempt(value => value + 1)}>重试查询</Button></p>}{references.length ? <div className="planning-reference-list">{references.map((reference) => <button type="button" key={reference.id} className="planning-reference" onClick={() => void useAppStore.getState().selectNode(reference.id)}><span>{reference.title}</span></button>)}</div> : <span className="planning-reference-empty">{referencesBusy ? '正在查找引用该条目的章节…' : '还没有发现 [[条目名称]] 形式的正文引用。'}</span>}</div> : null}{selected && <div className="entity-reference-panel"><div className="panel-title"><h3>关联规划资料</h3><span>明确名称或 Wiki 引用</span></div><div className="planning-reference-list">{relatedRecords(selected, data.entities).map(record => <button key={record.id} className="planning-reference" onClick={() => selectEntity(record.kind, record.id)}>{ENTITY_LABELS[record.kind]} · {record.title}</button>)}{!relatedRecords(selected, data.entities).length && <span className="planning-reference-empty">暂未发现关联的伏笔、时间线或剧情规划。</span>}</div></div>}{selected && kind === 'character' ? <CharacterAppearancePanel characterId={selected.id} /> : null}</div></> : <div className="empty-state"><p>从左侧选择一个条目。</p></div>}
          {selected && <><EntityHistoryPanel key={projectPath + ':' + selected.id} entity={selected} projectPath={projectPath} blocked={dirty || busy} onBusyChange={value => { setBusy(value); setDraftSaving(draftId, value) }} /><WikiRenamePanel key={projectPath + ':rename:' + selected.id} entity={selected} projectPath={projectPath} blocked={dirty || busy} onBusyChange={value => { setBusy(value); setDraftSaving(draftId, value) }} /></>}
        </div>
      </section>
    </div>
  </div>
}
