import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { expect, test, vi } from 'vitest'

const board = readFileSync('../scripts/agenthop_phone/index.html', 'utf8')
const chat = readFileSync('../scripts/agenthop_phone/chat.html', 'utf8')
const sessions = readFileSync('../scripts/agenthop_phone/sessions.js', 'utf8')

test('exposes Resume all as the only resume button in Master View', () => {
  const { window } = new JSDOM(board)
  try {
    const { document, DOMParser } = window
    const pane = document.querySelector('#session-pane').content
    const embeddedChat = new DOMParser().parseFromString(chat, 'text/html')
    const resumeButtons = [document, pane, embeddedChat].flatMap(root =>
      [...root.querySelectorAll('button')].filter(button => /\bresume\b/i.test(button.textContent)),
    )
    expect(resumeButtons).toEqual([document.querySelector('#resume-all')])
  } finally {
    window.close()
  }
})

test.each([
  { forkStatus: 'forked_started', deleteFails: false, panes: 1 },
  { forkStatus: 'forked_started', deleteFails: true, panes: 2 },
  { forkStatus: 'forked', deleteFails: false, panes: 2 },
])('settles Resume All with $forkStatus and deletion failure $deleteFails', async ({ forkStatus, deleteFails, panes }) => {
  const { window } = new JSDOM(board, { url: 'https://agenthop.test/agenthop/', runScripts: 'outside-only' })
  const { document } = window
  const ids = ['abc', 'def', '123', '456', '789'].map(suffix => '01911111-1234-7123-8123-123456789' + suffix)
  let threads = ids.map((id, index) => ({
    id,
    title: `Chat ${index}`,
    state: 'open',
    live_profiles: ['source'],
    model: index === 1 ? null : 'gpt-test',
    archived: index === 3,
    ephemeral: index === 4,
  }))
  let selected = 'source'
  const copyId = '01911111-1234-7123-8123-123456789ade'
  const requests = []
  const deletions = []
  const polls = []
  window.matchMedia = () => ({ matches: false })
  window.setInterval = poll => polls.push(poll)
  Object.defineProperty(document, 'hidden', { value: false })
  const response = (body, ok = true) => ({ ok, json: async () => body })
  window.fetch = async (path, options) => {
    switch (path) {
      case '/agenthop/api/session-overview':
        return response({ threads: structuredClone(threads) })
      case '/agenthop/api/desktop-controls':
        return response({ hidden: false })
      case '/agenthop/api/session-accounts':
        return response({ accounts: ['source', 'target'].map(id => ({
          id, active: id === selected, authenticated: true, selectable: true,
        })) })
      case '/agenthop/api/session-accounts/select':
        selected = JSON.parse(options.body).account
        return response({ account: selected })
      case '/agenthop/api/session-resume': {
        const request = JSON.parse(options.body)
        requests.push(request)
        if (request.session === ids[2]) {
          if (!request.forkRequest) return response({ detail: 'Open on source.', canFork: true }, false)
          const source = threads.find(row => row.id === request.session)
          threads.push({ ...source, id: copyId, live_profiles: ['target'] })
          return response({ session: copyId, account: 'target', status: forkStatus })
        }
        if (request.session === ids[1]) return response({ detail: 'Session is busy.' }, false)
        return response({ ...request, status: request.session === ids[0] ? 'launched' : 'connected' })
      }
      case `/agenthop/chat/api/threads/${ids[2]}/delete`:
        deletions.push(JSON.parse(options.body))
        if (deleteFails) return response({ detail: 'The original chat is active.' }, false)
        // A stale overview must not bring the deleted pane back.
        return response({ ok: true })
      default:
        throw new Error(`Unexpected request: ${path}`)
    }
  }

  try {
    window.eval(sessions)
    await vi.waitFor(() => expect(document.querySelector('[data-account="target"]')).not.toBeNull())
    const mobileModel = id => document.querySelector(`[data-session-key="${id}"] small`)?.textContent
    await vi.waitFor(() => expect(mobileModel(ids[0])).toBe('gpt-test'))
    expect(mobileModel(ids[1])).toBe('Model unavailable')
    threads = threads.map(row => row.id === ids[0] ? { ...row, model: 'gpt-test-updated' } : row)
    polls[0]()
    await vi.waitFor(() => expect(mobileModel(ids[0])).toBe('gpt-test-updated'))
    document.querySelector('[data-account="target"]').click()
    await vi.waitFor(() => expect(document.querySelector('#usage-status').textContent).toBe('Selected target.'))
    document.querySelector('#resume-all').click()
    const status = document.querySelector('#resume-all-status')
    await vi.waitFor(() => expect(status.textContent).toContain('1 reconnecting'))
    expect(requests.slice(0, 3)).toEqual(ids.slice(0, 3).map(session => ({ session, account: 'target' })))
    expect(requests[3]).toMatchObject({ session: ids[2], account: 'target', forkRequest: expect.any(String) })
    expect(deletions).toEqual(forkStatus === 'forked_started' ? [{ confirm: ids[2] }] : [])
    expect(document.querySelectorAll('[aria-label^="Chat 2"] .switch-status')).toHaveLength(panes)
    if (deleteFails) {
      expect(status.textContent).toContain('Deletion unconfirmed for 1 original chat')
      expect(document.querySelector('#session-workspace').textContent).toContain('The original chat is active.')
    }
    expect(status.textContent).toContain('1 failed')
    expect(document.querySelector('[aria-label="Chat 1"] .switch-status').textContent).toBe('Session is busy.')

    threads = threads.map(row => row.id === ids[0] ? { ...row, archived: true } : row)
    polls[0]()
    await vi.waitFor(() => expect(status.textContent).not.toContain('reconnecting'))
    expect(status.textContent).toContain(forkStatus === 'forked' ? '2 unconfirmed' : '1 unconfirmed')
  } finally {
    window.close()
  }
})
