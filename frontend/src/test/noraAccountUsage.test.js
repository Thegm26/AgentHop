import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { expect, test, vi } from 'vitest'

const html = readFileSync('../scripts/agenthop_phone/index.html', 'utf8')
const script = readFileSync('../scripts/agenthop_phone/call.mjs', 'utf8')
const workshop = readFileSync('../scripts/agenthop_phone/nora-studio.mjs', 'utf8')
const endpoint = '/agenthop/api/session-accounts'

function openNora(sessions = [], {expanded = false, autoStart = true} = {}) {
  const { window } = new JSDOM(expanded ? html : html.replace('id="nora-usage" open', 'id="nora-usage"'), {
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    url: 'https://agenthop.test/agenthop/?view=nora',
  })
  const usage = vi.fn(async () => ({ok: true, json: async () => ({accounts: []})}))
  const roster = vi.fn(async () => ({ok: true, json: async () => ({threads: sessions})}))
  const intervals = []
  const setInterval = window.setInterval.bind(window)
  window.setInterval = (callback, delay, ...args) => {
    intervals.push({callback, delay})
    return setInterval(callback, delay, ...args)
  }
  window.fetch = (url, options) => url.startsWith(endpoint) ? usage(url, options) :
    url === '/agenthop/chat/api/threads' ? roster(url, options) : Promise.resolve({ok: true, json: async () => ({})})
  const start = () => window.eval(script)
  if (autoStart) start()
  const byId = id => window.document.getElementById(id)
  const poll = () => intervals.filter(interval => interval.delay === 10_000).forEach(interval => interval.callback())
  return { window, usage, roster, intervals, poll, start, disclosure: byId('nora-usage'), list: byId('nora-usage-accounts'),
    status: byId('nora-usage-status') }
}

test('Nora loads usage automatically alongside sessions and keeps workshop tools hidden', async () => {
  const { window, usage } = openNora([], {expanded: true})
  try {
    await vi.waitFor(() => expect(window.document.getElementById('nora-usage-status').textContent).toBe('No Codex accounts configured.'))
    expect(usage).toHaveBeenCalledWith(endpoint, expect.objectContaining({cache: 'no-store'}))
    const sidebar = window.document.querySelector('.nora-sidebar')
    expect(Array.from(sidebar.children, child => child.id)).toEqual(['nora-usage', 'nora-open-sessions'])
    expect(sidebar.querySelector('button')).toBeNull()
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
  const {window, intervals, poll, roster} = openNora(sessions)
  try {
    const list = window.document.getElementById('nora-open-sessions-list')
    await vi.waitFor(() => expect(list.textContent).toBe('First session'))
    expect(window.document.querySelector('#nora-open-sessions button')).toBeNull()
    const link = list.querySelector('a')
    link.focus()
    expect(intervals.filter(interval => interval.delay === 10_000)).toHaveLength(2)
    poll()
    await vi.waitFor(() => expect(roster).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(list.querySelector('a')).toBe(link))
    sessions.push({id: 'second', title: 'Second session', live: true})
    window.dispatchEvent(new window.Event('focus'))
    await vi.waitFor(() => expect(list.children).toHaveLength(2))
    expect(window.document.activeElement.getAttribute('href')).toBe('/agenthop/?session=first')
    sessions[0].live = false
    poll()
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

test('loads accounts immediately, labels limits, and retains them on a failed automatic poll', async () => {
  const { window, usage, disclosure, list, poll, start, status } = openNora([], {autoStart: false})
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
    start()
    await vi.waitFor(() => expect(list.children).toHaveLength(5))
    expect(usage).toHaveBeenCalledExactlyOnceWith(endpoint, expect.objectContaining({ cache: 'no-store' }))
    const [selected, alternate, offline, signedOut, duplicate] = list.children
    expect(selected.querySelector('strong').textContent).toBe('primary')
    expect(selected.textContent).toMatch(/Selected.*0% left.*Reset time unknown.*100% left.*Resets/)
    expect(alternate.textContent).toMatch(/Stale.*Reset was due.*Usage unknown/)
    expect(offline.textContent).toBe('offlineUsage check failed')
    expect(signedOut.textContent).toContain('Sign-in required')
    expect(duplicate.textContent).toContain('Duplicate account')

    poll()
    await vi.waitFor(() => expect(status.textContent).toContain('previous usage'))
    expect(usage).toHaveBeenLastCalledWith(endpoint, expect.not.objectContaining({ method: 'POST' }))
    expect(list.children).toHaveLength(5)

    expect(disclosure.open).toBe(false)
    expect(usage).toHaveBeenCalledTimes(2)
  } finally {
    window.close()
  }
})

test('shows unavailable and empty states, then updates the selected account from the server', async () => {
  const { window, usage, list, poll, start, status } = openNora([], {autoStart: false})
  const result = accounts => ({ ok: true, json: async () => ({ accounts }) })
  usage.mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(result([]))
    .mockResolvedValueOnce(result([{ id: 'new selection', active: true, authenticated: true }]))
  try {
    start()
    await vi.waitFor(() => expect(status.textContent).toContain('unavailable'))
    poll()
    await vi.waitFor(() => expect(status.textContent).toContain('No Codex accounts configured'))
    window.dispatchEvent(new window.StorageEvent('storage', { key: 'agenthop.account.changed' }))
    await vi.waitFor(() => expect(list.textContent).toContain('new selectionSelected'))
    expect(usage).toHaveBeenLastCalledWith(endpoint, expect.not.objectContaining({ method: 'POST' }))
  } finally {
    window.close()
  }
})

test('polls both sidebar sections without overlap and recovers when the view returns', async () => {
  const {window, usage, roster, poll, start, list, status} = openNora([], {autoStart: false})
  const result = data => ({ok: true, json: async () => data})
  const account = {id: 'primary', active: true, authenticated: true, five_hour_used: 40}
  usage.mockResolvedValueOnce(result({accounts: [account]}))
  roster.mockResolvedValueOnce(result({threads: [{id: 'first', title: 'First session', live: true}]}))
  let releaseUsage, releaseRoster
  try {
    start()
    const sessions = window.document.getElementById('nora-open-sessions-list')
    const sessionStatus = window.document.getElementById('nora-open-sessions-status')
    await vi.waitFor(() => expect(list.textContent).toContain('60% left'))
    await vi.waitFor(() => expect(sessions.textContent).toBe('First session'))
    usage.mockImplementationOnce(() => new Promise(resolve => { releaseUsage = resolve }))
    roster.mockImplementationOnce(() => new Promise(resolve => { releaseRoster = resolve }))
    poll()
    poll()
    window.dispatchEvent(new window.Event('focus'))
    expect(usage).toHaveBeenCalledTimes(2)
    expect(roster).toHaveBeenCalledTimes(2)
    Object.defineProperty(window.document, 'hidden', {configurable: true, value: true})
    releaseUsage({ok: false, json: async () => ({})})
    releaseRoster({ok: false, json: async () => ({})})
    await vi.waitFor(() => expect(status.textContent).toContain('previous usage'))
    await vi.waitFor(() => expect(sessionStatus.textContent).toContain('previous sessions'))
    expect(list.textContent).toContain('60% left')
    expect(sessions.textContent).toBe('First session')
    poll()
    expect(usage).toHaveBeenCalledTimes(2)
    expect(roster).toHaveBeenCalledTimes(2)
    usage.mockResolvedValueOnce(result({accounts: [{...account, five_hour_used: 50}]}))
    roster.mockResolvedValueOnce(result({threads: [{id: 'second', title: 'Second session', live: true}]}))
    Object.defineProperty(window.document, 'hidden', {configurable: true, value: false})
    window.document.dispatchEvent(new window.Event('visibilitychange'))
    await vi.waitFor(() => expect(list.textContent).toContain('50% left'))
    await vi.waitFor(() => expect(sessions.textContent).toBe('Second session'))
    expect(usage).toHaveBeenCalledTimes(3)
    expect(roster).toHaveBeenCalledTimes(3)
  } finally { window.close() }
})

test('keeps previous limits when an individual account check fails, but clears them on sign-out', async () => {
  const {window, usage, poll, start, list} = openNora([], {autoStart: false})
  const result = accounts => ({ok: true, json: async () => ({accounts})})
  const account = {id: 'primary', active: true, authenticated: true}
  usage.mockResolvedValueOnce(result([{...account, status: 'ready', five_hour_used: 30}]))
    .mockResolvedValueOnce(result([{...account, status: 'error'}]))
    .mockResolvedValueOnce(result([{...account, authenticated: false, status: 'error'}]))
  try {
    start()
    await vi.waitFor(() => expect(list.textContent).toContain('70% left'))
    poll()
    await vi.waitFor(() => expect(list.textContent).toContain('Previous usage'))
    expect(list.textContent).toContain('70% left')
    poll()
    await vi.waitFor(() => expect(list.textContent).toContain('Sign-in required'))
    expect(list.textContent).not.toContain('70% left')
  } finally { window.close() }
})

test('marks a reset as stale while open without another account request', async () => {
  const { window, usage, start, list } = openNora([], {expanded: true, autoStart: false})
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
    start()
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
