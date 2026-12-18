import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { expect, test, vi } from 'vitest'

const id = '01911111-1234-7123-8123-123456789abc'
const fixture = { id, title: 'Archived fixture', archived: true, can_archive: true, live_profiles: [] }

test.each([
  ['index.html', 'sessions.js', '/agenthop/', '#board-archived-chats', '#board-archive-status'],
  ['chat.html', 'chat.mjs', '/agenthop/chat', '#archived-conversations', '#roster-archive-status'],
])('deletes an archived chat directly from %s', async (html, script, path, list, status) => {
  const dir = '../scripts/agenthop_phone/'
  const { window } = new JSDOM(readFileSync(dir + html, 'utf8'), {
    url: 'https://agenthop.test' + path, runScripts: 'outside-only',
  })
  const { document } = window
  let threads = [fixture]
  let fail = true
  const requests = []
  window.matchMedia = () => ({ matches: false })
  window.setInterval = () => 0
  window.confirm = vi.fn(() => false)
  const response = (body, ok = true) => ({ ok, json: async () => body })
  window.fetch = async (url, options) => {
    if (url.endsWith('/session-overview') || url.endsWith('/api/threads')) return response({ threads: structuredClone(threads) })
    if (url.endsWith('/session-accounts')) return response({ accounts: [] })
    if (url.endsWith('/desktop-controls')) return response({ hidden: false })
    if (url.endsWith('/api/model')) return response({})
    if (url.endsWith(`/${id}/delete`)) {
      requests.push(JSON.parse(options.body))
      if (fail) return response({ detail: 'Chat is busy.' }, false)
      threads = []
      return response({ ok: true })
    }
    throw new Error(`Unexpected request: ${url}`)
  }
  const remove = () => document.querySelector(`${list} button.archive-delete`)
  try {
    window.eval(readFileSync(dir + script, 'utf8'))
    await vi.waitFor(() => expect(remove()).not.toBeNull())
    remove().click()
    expect(requests).toEqual([])
    window.confirm.mockReturnValue(true)
    remove().click()
    await vi.waitFor(() => expect(document.querySelector(status).textContent).toBe('Chat is busy.'))
    expect(remove().disabled).toBe(false)
    fail = false
    remove().click()
    await vi.waitFor(() => expect(remove()).toBeNull())
    expect(requests).toEqual([{ confirm: id }, { confirm: id }])
    expect(document.querySelector(status).textContent).toBe('Chat deleted.')
    expect(document.querySelector(list).children).toHaveLength(0)
  } finally {
    window.close()
  }
})
