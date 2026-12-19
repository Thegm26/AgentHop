import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { expect, test, vi } from 'vitest'

const board = readFileSync('../scripts/agenthop_phone/index.html', 'utf8')
const call = readFileSync('../scripts/agenthop_phone/call.mjs', 'utf8')
const sessions = readFileSync('../scripts/agenthop_phone/sessions.js', 'utf8')
const transcribe = '/agenthop/chat/api/transcribe'
const speak = '/agenthop/chat/api/speak'
const threads = '/agenthop/chat/api/threads'
const workReports = '/agenthop/chat/api/nora-work'
const workKey = 'agenthop.nora.work'
const threadKey = 'agenthop.nora.thread'

function noraPage() {
  return new JSDOM(board, { runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://agenthop.test/agenthop/?view=nora' })
}

async function openCall(window, fetch) {
  const { document } = window
  const playback = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() }
  let audio
  const track = { enabled: true, addEventListener: vi.fn(), stop: vi.fn() }
  let microphone
  window.fetch = fetch
  window.AudioContext = class extends window.EventTarget {
    constructor() {
      super()
      audio = this
    }
    sampleRate = 48000
    state = 'suspended'
    destination = {}
    audioWorklet = { addModule: async () => {} }
    resume = vi.fn(async () => { this.state = 'running' })
    close = async () => {}
    decodeAudioData = async () => ({})
    createMediaStreamSource = () => ({ connect: vi.fn() })
    createBufferSource = () => {
      const source = {
        connect: playback.connect,
        disconnect: playback.disconnect,
        start() {
          playback.onended = () => source.onended?.()
          playback.start()
        },
        stop: playback.stop,
      }
      return source
    }
  }
  window.AudioWorkletNode = class {
    port = {}
    connect = vi.fn()
    disconnect = vi.fn()
    constructor() {
      microphone = this.port
    }
  }
  Object.defineProperty(window.navigator, 'mediaDevices', {
    value: { getUserMedia: async () => ({
      getTracks: () => [track],
      getAudioTracks: () => [track],
    }) },
  })
  const byId = id => document.getElementById(id)
  const status = () => byId('call-status').textContent
  window.eval(call)
  expect(document.querySelector('.agenthop-home')).toBeNull()
  expect(byId('call-panel').hidden).toBe(false)
  byId('call-toggle').click()
  await vi.waitFor(() => expect(status()).toMatch(/Listening…$/))

  function feed(count, level) {
    const data = new Int16Array(960).fill(level)
    for (let frame = 0; frame < count; frame++) microphone.onmessage({ data })
  }

  return { audio, byId, feed, playback, status, track }
}

function response(body, status = 200) {
  return { ok: status < 400, status, json: async () => body }
}

test.each([
  { muted: true, hidden: false },
  { muted: false, hidden: true },
  { muted: true, hidden: true },
])('tracks launched work (muted: $muted, background: $hidden)', async ({ muted, hidden }) => {
  const { window } = noraPage()
  const { document } = window
  if (hidden) {
    Object.defineProperty(window.navigator, 'locks', { value: {
      request: async (name, options, deliver) => {
        expect(name).toBe(workKey)
        expect(options).toEqual({ ifAvailable: true })
        return deliver({ name })
      },
    } })
  }
  const originalTimeout = window.setTimeout.bind(window)
  let poll
  window.setTimeout = (fn, delay) => {
    if (delay === 1500) {
      poll = fn
      return
    }
    return originalTimeout(fn, delay)
  }
  const setHidden = value => {
    Object.defineProperty(document, 'hidden', { configurable: true, value })
    document.dispatchEvent(new window.Event('visibilitychange'))
  }
  let scope
  let acknowledged = false
  const spoken = []
  const reports = [{ id: 1, thread: 'worker-id', label: 'Check the build',
    text: 'The build passed.', status: 'completed' }]
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: 'Start a new session to check the build.' })
    if (path === threads) {
      expect(JSON.parse(options.body).worker).toBe(true)
      scope = options.headers['X-AgentHop-Nora']
      return response({ id: 'worker-id', turn: 'worker-turn' })
    }
    if (path === workReports) {
      expect(options.headers['X-AgentHop-Nora']).toBe(scope)
      if (options.method === 'POST') {
        expect(JSON.parse(options.body)).toEqual({ id: 1 })
        acknowledged = true
      }
      return response({ reports: acknowledged ? [] : reports })
    }
    if (path === speak) {
      spoken.push(JSON.parse(options.body).text)
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, playback, track } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledOnce())
    if (hidden) setHidden(true)
    if (muted) {
      byId('call-mute').click()
      expect(track.enabled).toBe(false)
      expect(playback.stop).not.toHaveBeenCalled()
      feed(8, 2000)
      feed(45, 0)
    }
    poll()
    await vi.waitFor(() => expect(fetch.mock.calls.some(([path]) => path === workReports)).toBe(true))
    expect(acknowledged).toBe(false)
    expect(spoken).toHaveLength(1)
    if (hidden) expect(byId('call-panel').hasAttribute('data-puppet-paused')).toBe(true)
    playback.onended()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(2))
    expect(fetch.mock.calls.filter(([path]) => path === transcribe)).toHaveLength(1)
    expect(byId('call-handoffs').firstElementChild.textContent).toBe('Check the build · The build passed.')
    expect(byId('call-handoffs').querySelector('a').getAttribute('href')).toBe('/agenthop/?session=worker-id')
    expect(acknowledged).toBe(false)
    expect(spoken[1]).toBe('The build passed.')
    byId('call-interrupt').click()
    expect(playback.stop).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(acknowledged).toBe(true))
    poll()
    expect(spoken).toHaveLength(2)
  } finally {
    window.dispatchEvent(new window.Event('pagehide'))
    window.close()
  }
})

test('a reopened call retrieves unread work in the same scope even when playback is blocked', async () => {
  const { window } = noraPage()
  const reopened = noraPage().window
  const report = { id: 2, thread: 'worker-id', label: 'Publish the report',
    text: 'Codex needs approval to continue.', status: 'waitingOnApproval' }
  try {
    const original = await openCall(window, vi.fn())
    const [scope] = window.localStorage.getItem(workKey).split(':')
    window.dispatchEvent(new window.Event('pagehide'))
    expect(original.track.stop).toHaveBeenCalledOnce()
    reopened.localStorage.setItem(workKey, window.localStorage.getItem(workKey))
    const fetch = vi.fn(async (path, options) => {
      if (path === speak) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
      expect(path).toBe(workReports)
      expect(options.headers['X-AgentHop-Nora']).toBe(scope)
      return response(options.method === 'POST' ? { ok: true } : { reports: [report] })
    })
    const { audio, byId, playback, status } = await openCall(reopened, fetch)
    audio.state = 'suspended'
    audio.resume.mockResolvedValue(undefined)
    reopened.document.dispatchEvent(new reopened.Event('visibilitychange'))
    await vi.waitFor(() => expect(status()).toContain('Browser audio is paused.'))
    expect(byId('call-handoffs').textContent).toBe('Publish the report · Codex needs approval to continue.')
    expect(playback.start).not.toHaveBeenCalled()
  } finally {
    window.dispatchEvent(new window.Event('pagehide'))
    window.close()
    reopened.dispatchEvent(new reopened.Event('pagehide'))
    reopened.close()
  }
})

test('a pending worker result pauses Nora at a sentence boundary and the reply resumes', async () => {
  const { window } = noraPage()
  const first = 'The first sentence of the current answer is ready to play.'
  const second = 'The second sentence of the current answer should wait until Nora has finished speaking the result of the separate worker session.'
  const update = 'I reproduced the playback issue locally.'
  const report = { id: 3, thread: 'worker-id', label: 'Check the build',
    text: update, status: 'completed' }
  let sent
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: 'What did you find?' })
    if (path === threads) {
      sent = JSON.parse(options.body)
      return response({ id: 'existing-call' })
    }
    if (path === threads + '/existing-call') return response({ state: 'idle', flags: [], items: [
      { kind: 'userMessage', text: sent.text },
      { kind: 'agentMessage', text: first + ' ' + second },
    ] })
    if (path === workReports) return response(options.method === 'POST' ? { ok: true } : { reports: [report] })
    if (path === speak) return { ok: true, arrayBuffer: async () => JSON.parse(options.body).text }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { audio, byId, feed, playback } = await openCall(window, fetch)
    const played = []
    const makeSource = audio.createBufferSource
    audio.decodeAudioData = async text => text
    audio.createBufferSource = () => {
      const source = makeSource()
      const start = source.start
      source.start = () => { played.push(source.buffer); start() }
      return source
    }
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(played).toEqual([first]))
    window.document.dispatchEvent(new window.Event('visibilitychange'))
    await vi.waitFor(() => expect(fetch.mock.calls.some(([path]) => path === workReports)).toBe(true))
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(byId('call-handoffs').textContent).toBe('')
    playback.onended()
    await vi.waitFor(() => expect(played).toEqual([first, update]))
    expect(byId('call-handoffs').textContent).toContain(update)
    playback.onended()
    await vi.waitFor(() => expect(played).toEqual([first, update, second]))
    playback.onended()
    expect(byId('call-reply').textContent).toBe('Nora: ' + first + ' ' + second)
  } finally {
    window.dispatchEvent(new window.Event('pagehide'))
    window.close()
  }
})

test('Masterview opens and refocuses a separate Nora window', () => {
  const { window } = new JSDOM(board, { runScripts: 'outside-only', url: 'https://agenthop.test/agenthop/' })
  const focus = vi.fn()
  window.open = vi.fn(() => ({ focus, closed: false }))
  try {
    window.eval(call)
    expect(window.document.getElementById('call-panel').hidden).toBe(true)
    const launcher = window.document.getElementById('open-nora')
    launcher.click()
    launcher.click()
    expect(window.open).toHaveBeenCalledExactlyOnceWith(launcher.href, 'AgentHopNora', 'popup,width=500,height=680')
    expect(focus).toHaveBeenCalledTimes(2)
  } finally {
    window.close()
  }
})

test('Masterview removes the Nora chat from work panes when the call window saves it', async () => {
  const { window } = new JSDOM(board, { runScripts: 'outside-only', url: 'https://agenthop.test/agenthop/' })
  const nora = '01a28e33-ace4-7292-9376-84c39e850a5a'
  const work = '01a28e33-ace4-7292-9376-84c39e850a5b'
  window.matchMedia = () => ({ matches: false })
  window.fetch = async path => path.endsWith('session-overview') ? response({ threads: [
    { id: nora, title: 'Nora call', state: 'running' },
    { id: work, title: 'Build tests', state: 'running' },
  ] }) : response({ accounts: [], hidden: false })
  const panes = () => Array.from(window.document.querySelectorAll('#session-workspace iframe'), frame => frame.title)
  try {
    window.eval(sessions)
    await vi.waitFor(() => expect(panes()).toEqual(['Nora call', 'Build tests']))
    window.localStorage.setItem(threadKey, nora)
    window.dispatchEvent(new window.StorageEvent('storage', { key: threadKey, newValue: nora }))
    await vi.waitFor(() => expect(panes()).toEqual(['Build tests']))
  } finally {
    window.close()
  }
})

test('preserves ordinary pauses and resumes listening after a transcription error', async () => {
  const { window } = noraPage()
  const fetch = vi.fn(async () => response({ detail: 'Transcription unavailable.' }, 503))
  try {
    const { byId, feed, status } = await openCall(window, fetch)
    feed(8, 2000)
    feed(35, 0)
    expect(fetch).not.toHaveBeenCalled()
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toContain('Speak again'))
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][0]).toBe(transcribe)
    // Both speech segments, their pause, and 200 ms of trailing silence.
    expect(fetch.mock.calls[0][1].body.size).toBe(44 + (8 + 35 + 8 + 10) * 960 * 2)
    expect(byId('call-toggle').textContent).toBe('End call')
  } finally {
    window.close()
  }
})

test('Nora dispatches separate work immediately and speaks the handoff receipt', async () => {
  const { window } = noraPage()
  let confirmHandoff
  const fetch = vi.fn(async path => {
    if (path === transcribe) return response({ text: 'Open another session to check the build.' })
    if (path === threads) return new Promise(resolve => { confirmHandoff = resolve })
    if (path === speak) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, playback, status } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(byId('call-handoffs').textContent).toBe('Starting a separate session…'))
    expect(status()).toBe('Listening…')
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([transcribe, threads])
    expect(playback.start).not.toHaveBeenCalled()
    expect(JSON.parse(fetch.mock.calls[1][1].body).worker).toBe(true)
    confirmHandoff(response({ id: 'worker-id', turn: 'worker-turn' }))
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledOnce())
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([transcribe, threads, speak])
    expect(JSON.parse(fetch.mock.calls[2][1].body).text).toBe('I started a separate Codex session.')
    expect(byId('call-reply').textContent).toBe('Nora: I started a separate Codex session.')
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test('shows microphone activity only while listening with the microphone on', async () => {
  const { window } = noraPage()
  const fetch = vi.fn(async () => response({ text: '' }))
  try {
    const { byId, feed } = await openCall(window, fetch)
    const state = () => byId('call-panel').dataset.callState
    const level = () => Number(byId('call-panel').style.getPropertyValue('--mic-level'))
    expect(state()).toBe('listening')
    feed(1, 2000)
    expect(level()).toBeGreaterThan(0)
    feed(1, 0)
    expect(level()).toBe(0)
    feed(1, 2000)
    byId('call-mute').click()
    expect(state()).toBe('idle')
    feed(8, 2000)
    expect(level()).toBe(0)
    expect(fetch).not.toHaveBeenCalled()
    byId('call-mute').click()
    feed(8, 2000)
    expect(level()).toBeGreaterThan(0)
    byId('call-toggle').click()
    expect(state()).toBe('idle')
    expect(level()).toBe(0)
  } finally {
    window.close()
  }
})

test('migrates the tab-only Nora conversation and recovers after it is deleted', async () => {
  const { window } = noraPage()
  const id = '01a28e33-ace4-7292-9376-84c39e850a5a'
  window.sessionStorage.setItem(threadKey, id)
  const fetch = vi.fn(async path => {
    if (path === transcribe) return response({ text: 'Hello Nora.' })
    if (path === threads + '/' + id + '/send') return response({ detail: 'Conversation not found.' }, 404)
    if (path === threads) return response({ id: 'new-nora-thread' })
    return response({}, 502)
  })
  try {
    const { byId, feed, status } = await openCall(window, fetch)
    expect(status()).toBe('Resumed. Listening…')
    expect(byId('call-chat').getAttribute('href')).toBe('/agenthop/chat#' + id)
    expect(window.localStorage.getItem(threadKey)).toBe(id)
    expect(window.sessionStorage.getItem(threadKey)).toBeNull()
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toContain('Speak again to start fresh.'))
    expect(window.localStorage.getItem(threadKey)).toBeNull()
    expect(byId('call-chat').hidden).toBe(true)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(window.localStorage.getItem(threadKey)).toBe('new-nora-thread'))
    expect(fetch.mock.calls.map(([path]) => path).slice(0, 4)).toEqual([
      transcribe, threads + '/' + id + '/send', transcribe, threads,
    ])
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test('a fresh tab sends the first follow-up to the saved call chat', async () => {
  const { window } = noraPage()
  const id = '01a28e33-ace4-7292-9376-84c39e850a5a'
  const sent = []
  window.localStorage.setItem(threadKey, id)
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: 'Continue our last task.' })
    if (options.method === 'POST') sent.push({ path, text: JSON.parse(options.body).text })
    return response({ state: 'active', flags: [], items: [] })
  })
  try {
    const { byId, feed, status } = await openCall(window, fetch)
    expect(window.sessionStorage.getItem(threadKey)).toBeNull()
    expect(status()).toBe('Resumed. Listening…')
    expect(byId('call-chat').getAttribute('href')).toBe('/agenthop/chat#' + id)
    expect(fetch).not.toHaveBeenCalled()
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(sent).toEqual([{ path: threads + '/' + id + '/send', text: 'Continue our last task.' }]))
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test('captures and sends a follow-up while the first turn is still active', async () => {
  const { window } = noraPage()
  const sent = []
  let transcriptions = 0
  let complete = false
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: ['Check the build.', 'By the way, check the tests too.'][transcriptions++] })
    if (options.method === 'POST' && path.startsWith(threads)) {
      sent.push({ path, ...JSON.parse(options.body) })
      return response({ id: 'existing-call', turn: 'same-turn' })
    }
    if (path === threads + '/existing-call') return response({ state: 'active', flags: [], items: [
      ...sent.map(item => ({ kind: 'userMessage', text: item.text, client_id: item.requestId })),
      ...(complete ? [{ kind: 'agentMessage', text: 'I checked both.', phase: 'final_answer' }] : [
        { kind: 'agentMessage', text: 'I found the build log.' },
        { kind: 'commandExecution', status: 'inProgress' },
      ]),
    ] })
    if (path === speak) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, playback, status } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toBe('Working…'))
    await vi.waitFor(() => expect(byId('call-progress').textContent).toBe('I found the build log.\nRunning a command…'))
    expect(byId('call-mic-status').textContent).toBe('Mic on')
    feed(8, 2000)
    expect(Number(byId('call-panel').style.getPropertyValue('--mic-level'))).toBeGreaterThan(0)
    feed(45, 0)
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1]).toMatchObject({ path: threads + '/existing-call/send', text: 'By the way, check the tests too.', voice: true })
    complete = true
    await vi.waitFor(() => expect(status()).toBe('Speaking…'), { timeout: 2000 })
    expect(byId('call-reply').textContent).toBe('Nora: I checked both.')
    feed(8, 2000)
    expect(playback.stop).toHaveBeenCalledOnce()
    expect(status()).toBe('Listening…')
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test('opens explicitly separate work even while the Nora send is awaiting a receipt', async () => {
  const { window } = noraPage()
  const id = '01a28e33-ace4-7292-9376-84c39e850a5a'
  window.localStorage.setItem(threadKey, id)
  const transcripts = ['What changed?', 'By the way, open another session to check the build.']
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: transcripts.shift() })
    if (path === threads + '/' + id + '/send') {
      return new Promise(resolve => options.signal.addEventListener('abort', () => resolve(response({}, 503)), { once: true }))
    }
    if (path === threads) return response({ id: 'worker-id', turn: 'worker-turn' })
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, status } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toBe('Sending to Nora…'))
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(byId('call-handoffs').textContent).toBe('Started · check the build.'))
    const launches = fetch.mock.calls.filter(([path]) => path === threads)
    expect(launches).toHaveLength(1)
    expect(JSON.parse(launches[0][1].body).text).toContain('check the build.')
    expect(byId('call-handoffs').querySelector('a').getAttribute('href')).toBe('/agenthop/?session=worker-id')
    expect(window.localStorage.getItem(threadKey)).toBe(id)
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test('a stalled send releases the call for another question', async () => {
  const { window } = noraPage()
  const timeout = window.setTimeout.bind(window)
  window.setTimeout = (callback, delay) => timeout(callback, delay === 12_000 ? 50 : delay)
  const transcripts = ['What changed?', 'Nora.']
  let sendSignal
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: transcripts.shift() })
    if (path === threads) {
      sendSignal = options.signal
      return new Promise(() => {})
    }
    if (path === speak) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, status } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toContain('Delivery timed out.'))
    expect(sendSignal.aborted).toBe(true)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(byId('call-reply').textContent).toBe('Nora: I’m here. Go ahead.'))
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test.each([
  'mic noise', 'barge-in', 'suspended audio', 'audio blocked', 'audio paused during playback',
  'TTS unavailable', 'bad audio',
])(
  'handles %s when Nora answers a greeting',
  async scenario => {
    const { window } = noraPage()
    const chat = threads + '/existing-call'
    window.localStorage.setItem(threadKey, 'existing-call')
    let sent
    let deliver
    const fetch = vi.fn(async (path, options) => {
      if (path === transcribe) return response({ text: 'Hello, Nora.' })
      if (path === chat + '/send') {
        sent = JSON.parse(options.body)
        return response({ id: 'existing-call', turn: 'current-turn' })
      }
      if (path === chat) {
        return new Promise(resolve => {
          deliver = () => resolve(response({ state: 'idle', flags: [], items: [
            { kind: 'userMessage', client_id: sent.requestId, text: sent.text },
            { kind: 'agentMessage', phase: 'final_answer', text: 'Hello!' },
          ] }))
        })
      }
      if (path === speak) {
        expect(JSON.parse(options.body)).toEqual({ text: 'Hello!' })
        if (scenario === 'TTS unavailable') return response({ detail: 'Voice playback is unavailable on the laptop.' }, 503)
        return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
      }
      throw new Error('Unexpected request: ' + path)
    })
    try {
      const { audio, byId, feed, playback, status } = await openCall(window, fetch)
      feed(8, 2000)
      feed(45, 0)
      await vi.waitFor(() => expect(deliver).toBeTypeOf('function'))
      expect(fetch.mock.calls.filter(([path]) => path === speak)).toHaveLength(0)
      if (scenario === 'mic noise') feed(1, 2000)
      if (['suspended audio', 'audio blocked'].includes(scenario)) audio.state = 'suspended'
      if (scenario === 'audio blocked') audio.resume.mockResolvedValue(undefined)
      if (scenario === 'bad audio') audio.decodeAudioData = async () => { throw new Error('Invalid WAV') }
      deliver()
      const errors = {
        'audio blocked': 'Browser audio is paused. Restart the call to try again.',
        'TTS unavailable': 'Voice playback is unavailable on the laptop.',
        'bad audio': 'The browser couldn’t decode Nora’s audio.',
      }
      if (errors[scenario]) {
        await vi.waitFor(() => expect(status()).toContain(errors[scenario]))
        expect(playback.start).not.toHaveBeenCalled()
      } else {
        await vi.waitFor(() => expect(playback.start).toHaveBeenCalledOnce())
        expect(playback.connect).toHaveBeenCalledWith(audio.destination)
        expect(audio.resume).toHaveBeenCalledTimes(scenario === 'suspended audio' ? 2 : 1)
        if (scenario === 'barge-in') {
          feed(7, 2000)
          expect(playback.stop).not.toHaveBeenCalled()
          feed(1, 2000)
          expect(playback.stop).toHaveBeenCalledOnce()
          expect(status()).toBe('Listening…')
        }
        if (scenario === 'audio paused during playback') {
          audio.state = 'suspended'
          audio.dispatchEvent(new window.Event('statechange'))
          expect(playback.stop).toHaveBeenCalledOnce()
          await vi.waitFor(() => expect(status()).toContain('Browser audio is paused.'))
        }
      }
      expect(byId('call-reply').textContent).toBe('Nora: Hello!')
      byId('call-toggle').click()
    } finally {
      window.close()
    }
  },
)

test.each(['history lag', 'empty capture'])('keeps speaking successive replies after %s', async scenario => {
  const { window } = noraPage()
  const chat = threads + '/existing-call'
  window.localStorage.setItem(threadKey, 'existing-call')
  const answers = ['Hello!', 'I’m still here.', 'Yes, I can hear you.']
  const messages = []
  const spoken = []
  let captures = 0
  let receiveHistory
  let receiveEmptyCapture
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) {
      if (++captures === 3 && scenario === 'empty capture') {
        return new Promise(resolve => { receiveEmptyCapture = () => resolve(response({ text: '' })) })
      }
      return response({ text: 'Hello, Nora.' })
    }
    if (path === chat + '/send') {
      messages.push(JSON.parse(options.body))
      return response({ id: 'existing-call', turn: 'turn-' + messages.length })
    }
    if (path === chat) {
      const count = messages.length
      const page = ready => response({ state: 'idle', flags: [], items: messages.slice(0, count).flatMap(
        ({ requestId, text }, index) => [
          { kind: 'userMessage', client_id: requestId, text },
          ...(ready || index < count - 1
            ? [{ kind: 'agentMessage', phase: 'final_answer', text: answers[index] }]
            : []),
        ],
      ) })
      if (count === 2 && !receiveHistory) {
        if (scenario === 'history lag') {
          receiveHistory = () => {}
          return page(false)
        }
        return new Promise(resolve => { receiveHistory = () => resolve(page(true)) })
      }
      return page(true)
    }
    if (path === speak) {
      spoken.push(JSON.parse(options.body).text)
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    throw new Error('Unexpected request: ' + path)
  })

  try {
    const { byId, feed, playback, status } = await openCall(window, fetch)
    const ask = () => { feed(8, 2000); feed(45, 0) }
    const finishReply = async count => {
      await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(count), { timeout: 1_500 })
      expect(status()).toBe('Speaking…')
      expect(byId('call-reply').textContent).toBe('Nora: ' + answers[count - 1])
      playback.onended()
      await vi.waitFor(() => expect(status()).toBe('Listening…'))
      expect(byId('call-interrupt').hidden).toBe(true)
    }

    ask()
    await finishReply(1)
    ask()
    await vi.waitFor(() => expect(receiveHistory).toBeTypeOf('function'))
    if (scenario === 'empty capture') {
      ask()
      await vi.waitFor(() => expect(receiveEmptyCapture).toBeTypeOf('function'))
      receiveHistory()
      await vi.waitFor(() => expect(byId('call-progress').hidden).toBe(true))
      expect(playback.start).toHaveBeenCalledTimes(1)
      receiveEmptyCapture()
    }
    await finishReply(2)
    ask()
    await finishReply(3)
    expect(new Set(messages.map(message => message.requestId)).size).toBe(3)
    expect(spoken).toEqual(answers)
    expect(playback.disconnect).toHaveBeenCalledTimes(3)
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test.each(['preparing', 'playing'])('interrupts a %s reply and keeps the same call', async phase => {
  const { window } = noraPage()
  const messages = []
  let sent
  let replyAudioSignal
  let polls = 0
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: 'Hello Nora.' })
    if (options.method === 'POST' && path.startsWith(threads)) {
      messages.push(path)
      sent = JSON.parse(options.body)
      return response({ id: 'existing-call' })
    }
    if (path === threads + '/existing-call') {
      if (polls++ === 0) return response({}, 502)
      return response({ state: 'idle', flags: [], items: [
        { kind: 'userMessage', text: sent.text },
        { kind: 'agentMessage', text: 'Hello.' },
      ] })
    }
    if (path === speak) {
      replyAudioSignal = options.signal
      if (phase === 'playing') return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(new Error('Aborted')), { once: true })
      })
    }
    throw new Error('Unexpected request: ' + path)
  })

  try {
    const { byId, feed, playback, status } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toBe('Reconnecting to the call…'))
    await vi.waitFor(() => expect(status()).toBe(phase === 'playing' ? 'Speaking…' : 'Preparing spoken reply…'), { timeout: 2500 })
    const interrupt = byId('call-interrupt')
    expect(interrupt.hidden).toBe(false)
    interrupt.focus()
    interrupt.click()
    if (phase === 'preparing') expect(replyAudioSignal.aborted).toBe(true)
    expect(playback.stop).toHaveBeenCalledTimes(phase === 'playing' ? 1 : 0)
    expect(window.document.activeElement).toBe(byId('call-mute'))
    expect(interrupt.hidden).toBe(true)
    expect(status()).toBe('Listening…')
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(messages).toEqual([threads, threads + '/existing-call/send']))
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test('starts a long reply from the first chunk and prefetches only one part', async () => {
  const { window } = noraPage()
  const answer = [
    'Yes.',
    'The changes are ready for a wider test.',
    'I’ll check the second example before marking the work as complete.',
    'That will give us time to compare the results with the earlier run.',
  ]
  const requests = []
  let sent
  const fetch = async (path, options) => {
    if (path === transcribe) return response({ text: 'How is the work going?' })
    if (path === threads) {
      sent = JSON.parse(options.body)
      return response({ id: 'existing-call' })
    }
    if (path === threads + '/existing-call') return response({ state: 'idle', flags: [], items: [
      { kind: 'userMessage', text: sent.text },
      { kind: 'agentMessage', text: answer.join(' ') },
    ] })
    if (path === speak) return new Promise(resolve => requests.push({
      text: JSON.parse(options.body).text,
      signal: options.signal,
      resolve: () => resolve({ ok: true, arrayBuffer: async () => new ArrayBuffer(0) }),
    }))
    throw new Error('Unexpected request: ' + path)
  }

  try {
    const { byId, feed, playback, status } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(requests.map(request => request.text)).toEqual([answer.slice(0, 2).join(' ')]))
    expect(playback.start).not.toHaveBeenCalled()
    requests[0].resolve()
    await vi.waitFor(() => expect(status()).toBe('Speaking…'))
    expect(playback.start).toHaveBeenCalledTimes(1)
    expect(requests.map(request => request.text)).toEqual([answer.slice(0, 2).join(' '), answer[2]])
    requests[1].resolve()
    playback.onended()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(2))
    expect(requests[2].text).toBe(answer[3])
    byId('call-interrupt').click()
    expect(requests[2].signal.aborted).toBe(true)
    requests[2].resolve()
    expect(playback.start).toHaveBeenCalledTimes(2)
    expect(status()).toBe('Listening…')
  } finally {
    window.close()
  }
})

test.each([
  '[Read the setup notes.](https://example.test/guide)',
  'https://example.test/guide',
  '```sh\nexample. Test.\n```',
])('keeps rich reply formatting together for server cleanup', markup => {
  const { window } = noraPage()
  try {
    window.eval(call)
    const answer = 'The changes are ready for a wider test. ' + markup
      + ' I’ll check the second example before marking the work as complete. That will give us time to compare the results.'
    expect(window.speechChunks(answer)).toEqual([answer])
  } finally {
    window.close()
  }
})

test('a spoken count shows Masterview work statuses and excludes the private Nora call', async () => {
  const { window } = noraPage()
  const nora = '01a28e33-ace4-7292-9376-84c39e850a5a'
  window.localStorage.setItem(threadKey, nora)
  window.localStorage.setItem('agenthop.dismissed-unsaved-chats', JSON.stringify(['dismissed']))
  const overview = {
    threads: [
      { id: nora, state: 'running' },
      { id: 'build', state: 'running' },
      { id: 'review', state: 'waiting' },
      { id: 'other', state: 'open' },
      { id: 'broken', state: 'error' },
      { id: 'saved', state: null },
      { id: 'archived', state: 'open', archived: true },
      { id: 'archived-by-board', state: 'open', archived_in_agenthop: true },
      { id: 'child', state: 'running', parent: 'build' },
      { id: 'agent', state: 'running', is_agent: true },
      { id: 'failed', state: 'error', empty_failed_chat: true },
      { id: 'dismissed', state: 'open' },
    ],
    unlinked_terminals: [
      { pid: 1 },
      { pid: 2, last_requested_thread: 'build' },
      { pid: 3, last_requested_thread: nora },
    ],
  }
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: 'Nora, how many sessions do I have?' })
    if (path === '/agenthop/api/session-overview') return response(overview)
    if (path === speak) {
      expect(JSON.parse(options.body)).toEqual({ text: '5 work sessions. 1 running, 1 waiting.' })
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(1) }
    }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, status } = await openCall(window, fetch)
    expect(byId('call-sessions').hidden).toBe(true)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toBe('Speaking…'))
    expect(byId('call-sessions').hidden).toBe(false)
    expect(byId('call-sessions-message').textContent).toBe('5 in Masterview')
    expect([...byId('call-session-counts').children].map(row => row.textContent))
      .toEqual(['Running1', 'Waiting1', 'Open1', 'Error1', 'Unlinked1'])
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([transcribe, '/agenthop/api/session-overview', speak])
  } finally {
    window.close()
  }
})

test.each([
  [response({ threads: [] }), 'No work sessions in Masterview.', 'There are no work sessions in Masterview.'],
  [response({ detail: 'Offline' }, 503), 'Masterview unavailable. Ask again to retry.', 'I couldn’t read the work sessions in Masterview.'],
])('a spoken session status request handles empty or unavailable inventory', async (inventory, message, spoken) => {
  const { window } = noraPage()
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: 'Show me a view of my sessions.' })
    if (path === '/agenthop/api/session-overview') return inventory
    if (path === speak) {
      expect(JSON.parse(options.body)).toEqual({ text: spoken })
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(1) }
    }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, status } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toBe('Speaking…'))
    expect(byId('call-sessions').hidden).toBe(false)
    expect(byId('call-sessions-message').textContent).toBe(message)
    expect(byId('call-session-counts').hidden).toBe(true)
  } finally {
    window.close()
  }
})

test('a newer status question replaces a pending overview and speaks the requested count', async () => {
  const { window } = noraPage()
  const questions = ['How many sessions?', 'How many sessions are running?']
  let finishOldOverview
  const oldOverview = new Promise(resolve => { finishOldOverview = resolve })
  const inventory = vi.fn()
    .mockReturnValueOnce(oldOverview)
    .mockResolvedValueOnce(response({ threads: [
      { id: 'build', state: 'running' },
      { id: 'review', state: 'waiting' },
    ] }))
  const speech = vi.fn(async () => ({ ok: true, arrayBuffer: async () => new ArrayBuffer(1) }))
  const fetch = async (path, options) => {
    if (path === transcribe) return response({ text: questions.shift() })
    if (path === '/agenthop/api/session-overview') return inventory()
    if (path === speak) return speech(JSON.parse(options.body).text)
    throw new Error('Unexpected request: ' + path)
  }
  try {
    const { byId, feed, status } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(inventory).toHaveBeenCalledTimes(1))
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toBe('Speaking…'))
    finishOldOverview(response({ threads: [] }))
    await oldOverview
    await vi.waitFor(() => expect(byId('call-sessions-message').textContent).toBe('2 in Masterview'))
    expect(speech).toHaveBeenCalledExactlyOnceWith('1 session is running.')
  } finally {
    window.close()
  }
})
