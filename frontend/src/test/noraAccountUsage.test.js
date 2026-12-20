import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { expect, test, vi } from 'vitest'

const html = readFileSync('../scripts/agenthop_phone/index.html', 'utf8')
const script = readFileSync('../scripts/agenthop_phone/call.mjs', 'utf8')
const workshop = readFileSync('../scripts/agenthop_phone/nora-studio.mjs', 'utf8')
const endpoint = '/agenthop/api/session-accounts'

function openNora(sessions = [], {expanded = false} = {}) {
  const { window } = new JSDOM(expanded ? html : html.replace('id="nora-usage" open', 'id="nora-usage"'), {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'https://agenthop.test/agenthop/?view=nora',
  })
  const usage = vi.fn(async () => ({ok: true, json: async () => ({accounts: []})}))
  const intervals = []
  const setInterval = window.setInterval.bind(window)
  window.setInterval = (callback, delay, ...args) => {
    intervals.push({callback, delay})
    return setInterval(callback, delay, ...args)
  }
  window.fetch = (url, options) => url.startsWith(endpoint) ? usage(url, options) :
    Promise.resolve({ ok: true, json: async () => ({ threads: sessions }) })
  window.eval(script)
  const byId = id => window.document.getElementById(id)
  return { window, usage, intervals, disclosure: byId('nora-usage'), list: byId('nora-usage-accounts'),
    refresh: byId('nora-usage-refresh'), status: byId('nora-usage-status') }
}

test('Nora loads usage automatically alongside sessions and keeps workshop tools hidden', async () => {
  const { window, usage } = openNora([], {expanded: true})
  try {
    await vi.waitFor(() => expect(window.document.getElementById('nora-usage-status').textContent).toBe('No Codex accounts configured.'))
    expect(usage).toHaveBeenCalledWith(endpoint, expect.objectContaining({cache: 'no-store'}))
    const sidebar = window.document.querySelector('.nora-sidebar')
    expect(Array.from(sidebar.children, child => child.id)).toEqual(['nora-usage', 'nora-open-sessions'])
    expect(window.document.getElementById('nora-studio').hidden).toBe(true)
  } finally { window.close() }
})

test('lists open conversations in Nora with links to the Masterview chat', async () => {
  const { window } = openNora([
    { id: 'open-id', title: 'Open conversation', live: true },
    { id: 'saved-id', title: 'Saved conversation', live: false },
  ])
  try {
    const list = window.document.getElementById('nora-open-sessions-list')
    await vi.waitFor(() => expect(list.children).toHaveLength(1))
    expect(list.hidden).toBe(false)
    expect(list.querySelector('a').getAttribute('href')).toBe('/agenthop/?session=open-id')
    expect(window.document.querySelector('.agenthop-home')).toBeNull()
  } finally {
    window.close()
  }
})

test('refreshes open conversations on the live polling cadence and on focus', async () => {
  const sessions = [{id: 'first', title: 'First session', live: true}]
  const {window, intervals} = openNora(sessions)
  try {
    const list = window.document.getElementById('nora-open-sessions-list')
    await vi.waitFor(() => expect(list.textContent).toBe('First session'))
    expect(window.document.querySelector('#nora-open-sessions button')).toBeNull()
    const link = list.querySelector('a')
    link.focus()
    const poll = intervals.find(interval => interval.delay === 10_000)
    expect(poll).toBeDefined()
    poll.callback()
    await vi.waitFor(() => expect(list.querySelector('a')).toBe(link))
    sessions.push({id: 'second', title: 'Second session', live: true})
    window.dispatchEvent(new window.Event('focus'))
    await vi.waitFor(() => expect(list.children).toHaveLength(2))
    expect(window.document.activeElement.getAttribute('href')).toBe('/agenthop/?session=first')
    sessions[0].live = false
    poll.callback()
    await vi.waitFor(() => expect(list.textContent).toBe('Second session'))
  } finally { window.close() }
})

test('internal workshop results display on the drawing canvas without exposing the workshop', () => {
  const { window } = openNora()
  try {
    window.eval(`(() => { ${workshop} })()`)
    const panel = window.document.getElementById('call-panel')
    const detail = {answer: JSON.stringify({version: 1, shapes: [
      {type: 'circle', x: 240, y: 160, w: 60, h: 60, color: '#365750'},
    ]}), capturedAt: window.performance.now()}
    panel.dispatchEvent(new window.CustomEvent('nora:workshop-answer', {detail}))
    expect(window.document.getElementById('nora-studio').hidden).toBe(true)
    expect(window.document.getElementById('nora-drawing').hidden).toBe(false)
    expect(window.document.getElementById('nora-canvas').querySelectorAll('g')).toHaveLength(1)
    expect(JSON.parse(window.localStorage.getItem('agenthop.nora.scene.v1')).shapes).toHaveLength(1)
  } finally { window.close() }
})

test('reads existing accounts on disclosure, labels their limits, and uses the existing manual refresh', async () => {
  const { window, usage, disclosure, list, refresh, status } = openNora()
  const reset = Math.floor(Date.now() / 1000) + 3600
  const sample = [
    { id: 'alternate', active: false, authenticated: true, five_hour_used: 40, five_hour_reset: reset - 7200 },
    { id: 'primary', active: true, authenticated: true, five_hour_used: 100, weekly_used: 0, weekly_reset: reset },
    { id: 'offline', authenticated: true, status: 'error', weekly_used: 16 },
    { id: 'signed-out', authenticated: false },
    { id: 'duplicate', authenticated: true, duplicate: true },
  ]
  usage.mockResolvedValueOnce({ ok: true, json: async () => ({ accounts: sample }) })
    .mockResolvedValueOnce({ ok: false, json: async () => ({}) })
  try {
    expect(usage).not.toHaveBeenCalled()
    disclosure.querySelector('summary').click()
    await vi.waitFor(() => expect(list.children).toHaveLength(5))
    expect(usage).toHaveBeenCalledExactlyOnceWith(endpoint, expect.objectContaining({ cache: 'no-store' }))
    const [selected, alternate, offline, signedOut, duplicate] = list.children
    expect(selected.querySelector('strong').textContent).toBe('primary')
    expect(selected.textContent).toMatch(/Selected.*0% left.*Reset time unknown.*100% left.*Resets/)
    expect(alternate.textContent).toMatch(/Stale.*Reset was due.*Usage unknown/)
    expect(offline.textContent).toBe('offlineUsage check failed')
    expect(signedOut.textContent).toContain('Sign-in required')
    expect(duplicate.textContent).toContain('Duplicate account')

    refresh.click()
    expect(refresh.disabled).toBe(true)
    await vi.waitFor(() => expect(status.textContent).toContain('previous snapshot'))
    expect(refresh.disabled).toBe(false)
    expect(usage).toHaveBeenLastCalledWith(endpoint + '/refresh', expect.objectContaining({ method: 'POST' }))
    expect(list.children).toHaveLength(5)

    disclosure.open = false
    window.dispatchEvent(new window.StorageEvent('storage', { key: 'agenthop.account.changed' }))
    expect(usage).toHaveBeenCalledTimes(2)
  } finally {
    window.close()
  }
})

test('shows unavailable and empty states, then updates the selected account from the server', async () => {
  const { window, usage, disclosure, list, refresh, status } = openNora()
  const result = accounts => ({ ok: true, json: async () => ({ accounts }) })
  usage.mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(result([]))
    .mockResolvedValueOnce(result([{ id: 'new selection', active: true, authenticated: true }]))
  try {
    disclosure.open = true
    await vi.waitFor(() => expect(status.textContent).toContain('unavailable'))
    refresh.click()
    await vi.waitFor(() => expect(status.textContent).toContain('No Codex accounts configured'))
    window.dispatchEvent(new window.StorageEvent('storage', { key: 'agenthop.account.changed' }))
    await vi.waitFor(() => expect(list.textContent).toContain('new selectionSelected'))
    expect(usage).toHaveBeenLastCalledWith(endpoint, expect.not.objectContaining({ method: 'POST' }))
  } finally {
    window.close()
  }
})

test('marks a reset as stale while open without another account request', async () => {
  const { window, usage, disclosure, list } = openNora()
  const reset = 1_900_000_000
  const clock = vi.spyOn(window.Date, 'now').mockReturnValue(reset * 1000 - 1000)
  const schedule = window.setTimeout.bind(window)
  let markStale
  window.setTimeout = (callback, delay, ...args) => {
    if (delay === 1000) markStale = callback
    else return schedule(callback, delay, ...args)
  }
  usage.mockResolvedValue({ ok: true, json: async () => ({
    accounts: [{ id: 'primary', active: true, authenticated: true, five_hour_used: 90, five_hour_reset: reset }],
  }) })
  try {
    disclosure.open = true
    await vi.waitFor(() => expect(list.textContent).toContain('10% left'))
    clock.mockReturnValue(reset * 1000)
    markStale()
    expect(list.textContent).toContain('Stale')
    expect(list.textContent).not.toContain('10% left')
    expect(usage).toHaveBeenCalledTimes(1)
  } finally {
    clock.mockRestore()
    window.close()
  }
})
