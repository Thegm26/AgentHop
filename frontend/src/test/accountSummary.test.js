import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { expect, test, vi } from 'vitest'

test('keeps usage and limit details inside the account switcher', async () => {
  const board = readFileSync('../scripts/agenthop_phone/index.html', 'utf8')
  const sessions = readFileSync('../scripts/agenthop_phone/sessions.js', 'utf8')
  const { window } = new JSDOM(board, { url: 'https://agenthop.test/agenthop/', runScripts: 'outside-only' })
  const { document } = window
  window.matchMedia = () => ({ matches: false })
  const thread = { id: '01911111-1234-7123-8123-123456789abc', title: 'Existing chat', state: 'open', live_profiles: ['blocked'] }
  const accounts = [
    { id: 'selected', active: true, authenticated: true, five_hour_used: 39, weekly_used: 36 },
    { id: 'blocked', authenticated: true, status: 'blocked', five_hour_used: 100, weekly_used: 45 },
  ]
  window.fetch = async path => ({ ok: true, json: async () => {
    if (path.endsWith('/session-accounts')) return { accounts }
    if (path.endsWith('/session-overview')) return { threads: [thread] }
    if (path.endsWith('/desktop-controls')) return { hidden: false }
    throw new Error(`Unexpected request: ${path}`)
  } })
  try {
    window.eval(sessions)
    await vi.waitFor(() => expect(document.querySelector('[aria-label="Existing chat"] .switch-session').textContent).toBe('Resume on selected'))
    const menu = document.querySelector('#account-menu')
    expect(menu.textContent).toContain('5h 61% left · Week 64% left')
    expect(menu.textContent).toContain('5h 0% left · Week 55% left · Limit reached')
    expect(menu.querySelector('.account-selected').textContent).toBe('Selected')
    const outsideMenu = document.body.cloneNode(true)
    outsideMenu.querySelector('#account-menu').remove()
    expect(outsideMenu.textContent).not.toMatch(/% left|Limit reached/)
    expect(document.querySelector('#account-list')).toBeNull()
    expect(document.querySelector('[aria-label="Existing chat"] iframe').getAttribute('src')).toContain(thread.id)
  } finally {
    window.close()
  }
})
