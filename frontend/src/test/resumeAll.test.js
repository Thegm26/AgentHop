import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { expect, test, vi } from 'vitest'

const board = readFileSync('../scripts/agenthop_phone/index.html', 'utf8')
const sessions = readFileSync('../scripts/agenthop_phone/sessions.js', 'utf8')

test('resumes open sessions on the selected account and settles each outcome', async () => {
  const { window } = new JSDOM(board, { url: 'https://agenthop.test/agenthop/', runScripts: 'outside-only' })
  const { document } = window
  const ids = ['abc', 'def', '123', '456', '789'].map(suffix => '01911111-1234-7123-8123-123456789' + suffix)
  let threads = ids.map((id, index) => ({
    id,
    title: `Chat ${index}`,
    state: 'open',
    live_profiles: ['source'],
    archived: index === 3,
    ephemeral: index === 4,
  }))
  let selected = 'source'
  const requests = []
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
        if (request.session === ids[1]) return response({ detail: 'Session is busy.' }, false)
        return response({ ...request, status: request.session === ids[0] ? 'launched' : 'connected' })
      }
      default:
        throw new Error(`Unexpected request: ${path}`)
    }
  }

  try {
    window.eval(sessions)
    await vi.waitFor(() => expect(document.querySelector('[data-account="target"]')).not.toBeNull())
    document.querySelector('[data-account="target"]').click()
    await vi.waitFor(() => expect(document.querySelector('#usage-status').textContent).toBe('Selected target.'))
    document.querySelector('#resume-all').click()
    const status = document.querySelector('#resume-all-status')
    await vi.waitFor(() => expect(status.textContent).toContain('1 reconnecting'))
    expect(requests).toEqual(ids.slice(0, 3).map(session => ({ session, account: 'target' })))
    expect(status.textContent).toContain('1 failed')
    expect(document.querySelector('[aria-label="Chat 1"] .switch-status').textContent).toBe('Session is busy.')

    threads = threads.map(row => row.id === ids[0] ? { ...row, archived: true } : row)
    polls[0]()
    await vi.waitFor(() => expect(status.textContent).toContain('1 unconfirmed'))
    expect(status.textContent).not.toContain('reconnecting')

    document.querySelector('[aria-label="Chat 2"] .switch-session').click()
    await vi.waitFor(() => expect(requests).toHaveLength(4))
    expect(requests[3]).toEqual({ session: ids[2], account: 'target' })
  } finally {
    window.close()
  }
})
