import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useAppStore } from '../src/stores/app-store'
import { projectApi } from '../src/lib/api'
import { saveWorkspace } from '../src/lib/draft-guard'
import { useState } from 'react'
import { useUnsavedDraft } from '../src/hooks/useUnsavedDraft'
import { UnsavedChangesDialog } from '../src/components/UnsavedChangesDialog'
import { confirmDraftNavigation, decideDraftNavigation, dirtyDrafts, registerDraft, setDraftSaving, runGuarded, saveActiveDrafts } from '../src/lib/draft-guard'
afterEach(async () => { await act(async () => { await decideDraftNavigation('cancel') }); cleanup() })
it('saves a dirty manuscript after the form and propagates a manuscript failure', async () => {
  const state = useAppStore.getState()
  const saveForm = vi.fn(async () => true)
  const path = 'save-all-' + crypto.randomUUID()
  await state.createProject({ path, title: '校样', author: '', description: '', genre: '', targetWords: 0 })
  useAppStore.getState().updateContent('刚刚改好的正文')
  const saveDocument = vi.fn(state.saveCurrentDocument).mockResolvedValueOnce(false)
  const unregister = registerDraft({ id: 'side-note', label: '批注', dirty: true, save: saveForm, discard: vi.fn() })
  useAppStore.setState({ saveCurrentDocument: saveDocument, saveState: 'idle' })
  try {
    expect(await saveWorkspace('手动保存')).toBe(false)
    expect(saveForm).toHaveBeenCalledOnce()
    expect(saveDocument).toHaveBeenCalledWith('手动保存')
    const retryForm = registerDraft({ id: 'side-note-2', label: '批注', dirty: true, save: saveForm, discard: vi.fn() })
    try {
      expect(await saveWorkspace('再次保存')).toBe(true)
      const nodeId = useAppStore.getState().document!.node.id
      expect((await projectApi.getDocument({ projectPath: path, nodeId })).content).toBe('刚刚改好的正文')
    } finally { retryForm() }
  } finally { unregister(); useAppStore.setState(state, true) }
})

function Form({ save }: { save: (value: string) => Promise<boolean> }) {
  const [value, setValue] = useState('')
  const [baseline, setBaseline] = useState('')
  useUnsavedDraft('test', '人物资料', value !== baseline, async () => { if (!await save(value)) return false; setBaseline(value); return true }, () => setValue(baseline))
  return <><input aria-label="姓名" value={value} onChange={event => setValue(event.target.value)} /><UnsavedChangesDialog /></>
}
it('cancel retains content; discard restores it before navigation', async () => {
  const save = vi.fn().mockResolvedValue(true); render(<Form save={save} />)
  fireEvent.change(screen.getByLabelText('姓名'), { target: { value: '林月' } })
  let allowed!: Promise<boolean>; act(() => { allowed = confirmDraftNavigation() })
  fireEvent.click(screen.getByRole('button', { name: '继续编辑' }))
  expect(await allowed).toBe(false); expect(dirtyDrafts()).toHaveLength(1)
  act(() => { allowed = confirmDraftNavigation() }); fireEvent.click(screen.getByRole('button', { name: '放弃修改并离开' }))
  expect(await allowed).toBe(true); expect((screen.getByLabelText('姓名') as HTMLInputElement).value).toBe(''); expect(save).not.toHaveBeenCalled()
})
it('save failures block navigation and retain the latest form for retry', async () => {
  const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true); render(<Form save={save} />)
  fireEvent.change(screen.getByLabelText('姓名'), { target: { value: '林月' } })
  let allowed!: Promise<boolean>; act(() => { allowed = confirmDraftNavigation() })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存后离开' })) })
  await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('人物资料未保存'))
  expect(dirtyDrafts()).toHaveLength(1)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '保存后离开' })) })
  expect(await allowed).toBe(true); expect(save).toHaveBeenLastCalledWith('林月'); expect(dirtyDrafts()).toHaveLength(0)
})
it('manual save clears dirty state and only the first queued navigation runs', async () => {
  const save = vi.fn().mockResolvedValue(true); render(<Form save={save} />)
  fireEvent.change(screen.getByLabelText('姓名'), { target: { value: '首稿' } })
  await act(async () => { expect(await saveActiveDrafts()).toBe(true) }); expect(dirtyDrafts()).toHaveLength(0)
  fireEvent.change(screen.getByLabelText('姓名'), { target: { value: '次稿' } })
  const first = vi.fn(), second = vi.fn(); act(() => { runGuarded(first); runGuarded(second) })
  await act(async () => { await decideDraftNavigation('save') }); expect(first).toHaveBeenCalledOnce(); expect(second).not.toHaveBeenCalled()
})

it('blocks navigation and discard while a manual save is pending', async () => {
  const discard = vi.fn(), action = vi.fn()
  const unregister = registerDraft({ id: 'pending', label: '资料', dirty: true, save: async () => true, discard })
  try {
    setDraftSaving('pending', true)
    expect(await confirmDraftNavigation()).toBe(false)
    runGuarded(action); await decideDraftNavigation('discard')
    expect(action).not.toHaveBeenCalled(); expect(discard).not.toHaveBeenCalled()
    setDraftSaving('pending', false)
    const result = confirmDraftNavigation(); await decideDraftNavigation('discard'); expect(await result).toBe(true)
  } finally { unregister() }
})
