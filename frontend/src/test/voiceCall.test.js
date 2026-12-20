import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { expect, test, vi } from 'vitest'

const board = readFileSync('../scripts/agenthop_phone/index.html', 'utf8')
const call = readFileSync('../scripts/agenthop_phone/call.mjs', 'utf8')
const workshop = readFileSync('../scripts/agenthop_phone/nora-studio.mjs', 'utf8')
const sessions = readFileSync('../scripts/agenthop_phone/sessions.js', 'utf8')
const transcribe = '/agenthop/chat/api/transcribe'
const speak = '/agenthop/chat/api/speak'
const threads = '/agenthop/chat/api/threads'
const workReports = '/agenthop/chat/api/nora-work'
const threadKey = 'agenthop.nora.thread'
const workKey = 'agenthop.nora.work'

function noraPage() {
  const page = new JSDOM(board, {
    runScripts: 'outside-only', pretendToBeVisual: true, url: 'https://agenthop.test/agenthop/?view=nora',
  })
  const { window } = page
  window.document.getElementById('nora-usage').open = false
  const close = window.close.bind(window)
  window.close = () => {
    window.dispatchEvent(new window.Event('pagehide'))
    close()
  }
  return page
}

async function openCall(window, fetch, {deferGreeting = false} = {}) {
  const { document } = window
  const playback = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() }
  let audio
  const track = { enabled: true, addEventListener: vi.fn(), stop: vi.fn() }
  let microphone
  let micGeneration = 0
  const spoken = []
  const greetingBuffer = {}
  const greeting = {requested: false, played: false}
  let releaseGreeting
  window.fetch = async (path, options) => {
    if (path === threads && !options.method) return response({ threads: [] })
    if (path === '/agenthop/api/session-accounts') return response({ accounts: [] })
    if (path === speak && JSON.parse(options.body).text === 'Hi, I’m here.') {
      greeting.requested = true
      greeting.signal = options.signal
      if (deferGreeting) await new Promise(resolve => { releaseGreeting = resolve })
      return {ok: true, arrayBuffer: async () => greetingBuffer}
    }
    if (path === speak) spoken.push(JSON.parse(options.body).text)
    return fetch(path, options)
  }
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
    decodeAudioData = async buffer => buffer === greetingBuffer ? greetingBuffer : ({})
    createMediaStreamSource = () => ({ connect: vi.fn() })
    createBufferSource = () => {
      const source = {
        connect(...args) { if (source.buffer !== greetingBuffer) playback.connect(...args) },
        disconnect(...args) { if (source.buffer !== greetingBuffer) playback.disconnect(...args) },
        start() {
          if (source.buffer === greetingBuffer) {
            greeting.played = true
            queueMicrotask(() => source.onended?.())
            return
          }
          playback.onended = () => source.onended?.()
          playback.start()
        },
        stop: playback.stop,
      }
      return source
    }
  }
  window.AudioWorkletNode = class {
    port = { postMessage: ({ generation }) => { micGeneration = generation } }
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
  if (!deferGreeting) await vi.waitFor(() => {
    expect(greeting.played).toBe(true)
    expect(status()).toMatch(/Listening…$/)
  })

  function feed(count, level, generation = micGeneration) {
    const data = { frame: new Int16Array(960).fill(level), generation }
    for (let frame = 0; frame < count; frame++) microphone.onmessage({ data })
  }

  return { audio, byId, feed, playback, spoken, status, track, greeting, releaseGreeting: () => releaseGreeting?.() }
}

function response(body, status = 200) {
  return { ok: status < 400, status, json: async () => body }
}

test('opens the call immediately and speaks one short greeting once audio is ready', async () => {
  const {window} = noraPage()
  try {
    const fetch = vi.fn(async () => response({reports: []}))
    const {byId, status, greeting, releaseGreeting} = await openCall(window, fetch, {deferGreeting: true})
    expect(greeting.requested).toBe(true)
    expect(greeting.played).toBe(false)
    expect(status()).toBe('Hi, I’m here. Listening…')
    expect(byId('call-mute').disabled).toBe(false)
    releaseGreeting()
    await vi.waitFor(() => expect(greeting.played).toBe(true))
    await vi.waitFor(() => expect(status()).toBe('Listening…'))
    byId('call-toggle').click()
  } finally { window.close() }
})

test('cancels the opening greeting when the user speaks first', async () => {
  const {window} = noraPage()
  try {
    const fetch = vi.fn(async () => response({reports: []}))
    const {byId, feed, status, greeting, releaseGreeting} = await openCall(window, fetch, {deferGreeting: true})
    feed(8, 2000)
    expect(greeting.signal.aborted).toBe(true)
    expect(status()).toBe('Listening…')
    releaseGreeting()
    expect(greeting.played).toBe(false)
    byId('call-toggle').click()
  } finally { window.close() }
})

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
    expect(byId('call-work-result').hidden).toBe(true)
    expect(acknowledged).toBe(false)
    expect(spoken[1]).toBe('I started a separate Codex session.')
    playback.onended()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(3))
    expect(spoken[2]).toBe('The build passed.')
    expect(byId('call-work-message').textContent).toBe('The build passed.')
    byId('call-interrupt').click()
    expect(playback.stop).toHaveBeenCalledOnce()
    await vi.waitFor(() => expect(acknowledged).toBe(true))
    poll()
    expect(spoken).toHaveLength(3)
  } finally {
    window.dispatchEvent(new window.Event('pagehide'))
    window.close()
  }
})

test('a reopened call retrieves unread work in the same scope even when playback is blocked', async () => {
  const { window } = noraPage()
  const reopened = noraPage().window
  const afterReload = noraPage().window
  const report = { id: 2, thread: 'worker-id', label: 'Publish the report',
    text: 'The report was published.', status: 'completed' }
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
    expect(byId('call-work-result').hidden).toBe(false)
    expect(byId('call-work-message').textContent).toBe(report.text)
    expect(byId('call-work-link').getAttribute('href')).toBe('/agenthop/?session=worker-id')
    expect(playback.start).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(fetch.mock.calls.some(([path, options]) =>
      path === workReports && options.method === 'POST')).toBe(true))
    for (const key of [workKey, workKey + '.history']) {
      afterReload.localStorage.setItem(key, reopened.localStorage.getItem(key))
    }
    afterReload.eval(call)
    const history = afterReload.document.getElementById('nora-work-history')
    expect(history.hidden).toBe(false)
    expect(history.textContent).toContain(report.text)
  } finally {
    window.dispatchEvent(new window.Event('pagehide'))
    window.close()
    reopened.dispatchEvent(new reopened.Event('pagehide'))
    reopened.close()
    afterReload.close()
  }
})

test('a pending worker result pauses Nora at a sentence boundary and the reply resumes', async () => {
  const { window } = noraPage()
  const first = 'The first sentence of the current answer is ready to play.'
  const second = 'The second sentence should wait until the worker update has played.'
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
    expect(byId('call-work-result').hidden).toBe(true)
    playback.onended()
    await vi.waitFor(() => expect(played).toEqual([first, update]))
    expect(byId('call-work-message').textContent).toBe(update)
    playback.onended()
    await vi.waitFor(() => expect(played).toEqual([first, update, second]))
    playback.onended()
    expect(byId('call-reply')).toBeNull()
  } finally {
    window.dispatchEvent(new window.Event('pagehide'))
    window.close()
  }
})

test.each([
  [1920, 1080, 'popup,width=1200,height=860'],
  [700, 600, 'popup,width=700,height=600'],
])('Masterview sizes and refocuses Nora on a %sx%s screen', (width, height, features) => {
  const { window } = new JSDOM(board, { runScripts: 'outside-only', url: 'https://agenthop.test/agenthop/' })
  Object.defineProperties(window.screen, { availWidth: { value: width }, availHeight: { value: height } })
  const focus = vi.fn()
  window.open = vi.fn(() => ({ focus, closed: false }))
  try {
    window.eval(call)
    expect(window.document.getElementById('call-panel').hidden).toBe(true)
    const launcher = window.document.getElementById('open-nora')
    launcher.click()
    launcher.click()
    expect(window.open).toHaveBeenCalledExactlyOnceWith(launcher.href, 'AgentHopNora', features)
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

test.each([
  { stage: 'before the pause', quietFrames: 4, keptFrames: 4 },
  { stage: 'during transcription', quietFrames: 45, keptFrames: 10 },
])('muting $stage sends one utterance and preserves the working state', async ({ stage, quietFrames, keptFrames }) => {
  const { window } = noraPage()
  const thread = threads + '/existing-call'
  let releaseTranscript
  let sent
  let complete = false
  window.localStorage.setItem(threadKey, 'existing-call')
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return new Promise(resolve => { releaseTranscript = resolve })
    if (path === thread + '/send') {
      sent = JSON.parse(options.body)
      return response({ id: 'existing-call' })
    }
    if (path === thread) return response({ state: complete ? 'idle' : 'active', flags: [], items: [
      { kind: 'userMessage', client_id: sent.requestId },
      complete
        ? { kind: 'agentMessage', phase: 'final_answer', text: 'I checked the build.' }
        : { kind: 'commandExecution', status: 'inProgress' },
    ] })
    if (path === workReports) return response({ reports: [] })
    if (path === speak) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    throw new Error('Unexpected request: ' + path)
  })
  const requestsTo = path => fetch.mock.calls.filter(([url]) => url === path)
  try {
    const { byId, feed, playback, status, track, spoken: speechRequests } = await openCall(window, fetch)
    feed(8, 2000)
    feed(quietFrames, 0)
    if (stage === 'during transcription') {
      await vi.waitFor(() => expect(releaseTranscript).toBeTypeOf('function'))
    } else {
      expect(requestsTo(transcribe)).toHaveLength(0)
    }
    byId('call-mute').click()
    expect(track.enabled).toBe(false)
    expect(byId('call-mic-status').textContent).toBe('Mic muted')
    feed(10, 3000)
    feed(45, 0)
    await vi.waitFor(() => expect(releaseTranscript).toBeTypeOf('function'))
    expect(status()).toBe('Transcribing…')
    expect(requestsTo(transcribe)[0][1].body.size).toBe(44 + (8 + keptFrames) * 960 * 2)

    releaseTranscript(response({ text: 'Check the build.' }))
    await vi.waitFor(() => expect(requestsTo(thread)).toHaveLength(1))
    expect(status()).toBe('Working…')
    expect(byId('call-mic-status').textContent).toBe('Mic muted')
    feed(10, 3000)
    feed(45, 0)
    complete = true
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledOnce(), { timeout: 2000 })
    expect(speechRequests.at(-1)).toBe('I checked the build.')
    expect(requestsTo(thread).length).toBeGreaterThan(1)
    expect(requestsTo(transcribe)).toHaveLength(1)
    expect(requestsTo(thread + '/send')).toHaveLength(1)
    playback.onended()
    await vi.waitFor(() => expect(status()).toBe('Idle'))
    expect(byId('call-mic-status').textContent).toBe('Mic muted')
    byId('call-mute').click()
    // Simulate frames that were posted by the worklet before it received the mute message.
    feed(8, 3000, 0)
    feed(45, 0, 0)
    await Promise.resolve()
    expect(requestsTo(transcribe)).toHaveLength(1)
    expect(byId('call-panel').style.getPropertyValue('--mic-level')).toBe('0')
  } finally {
    window.close()
  }
})

test('Nora starts speaking before a slow launch and speaks the verified receipt', async () => {
  const { window } = noraPage()
  let confirmHandoff
  const fetch = vi.fn(async path => {
    if (path === transcribe) return response({ text: 'Open another session to check the build.' })
    if (path === threads) return new Promise(resolve => { confirmHandoff = resolve })
    if (path === speak) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, playback, status, spoken: speechRequests } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(confirmHandoff).toBeTypeOf('function'))
    expect(byId('call-work-result').hidden).toBe(true)
    expect(status()).toBe('Speaking…')
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([transcribe, speak, threads])
    expect(playback.start).toHaveBeenCalledOnce()
    expect(speechRequests).toEqual(['I’ll ask a separate Codex session to check the build.'])
    expect(JSON.parse(fetch.mock.calls[2][1].body).worker).toBe(true)
    confirmHandoff(response({ id: 'worker-id', turn: 'worker-turn' }))
    playback.onended()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(2))
    expect(speechRequests.at(-1)).toBe('I started a separate Codex session.')
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test('a slow controller tool starts after playback and yields to the next spoken reply', async () => {
  const { window } = noraPage()
  const chat = threads + '/existing-call'
  window.localStorage.setItem(threadKey, 'existing-call')
  const transcripts = ['Check the build session.', 'The mascot is missing.']
  const requests = []
  let finishTool
  let firstPlayback
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: transcripts.shift() })
    if (path === chat + '/send') {
      requests.push(JSON.parse(options.body).requestId)
      return response({ id: 'existing-call', turn: 'turn-' + requests.length })
    }
    const firstReply = chat + '/voice-reply?requestId=' + requests[0]
    if (path === firstReply && options.method === 'POST') {
      firstPlayback()
      return response({ ok: true })
    }
    if (path === firstReply) return response({ text: 'I’ll check the build session.', opening: true })
    if (path === firstReply + '&phase=final') return new Promise(resolve => { finishTool = resolve })
    if (path === chat + '/voice-reply?requestId=' + requests[1]) {
      return response({ text: 'I hear you. Where did the mascot disappear?' })
    }
    if (path === speak) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    if (path === workReports) return response({ reports: [] })
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { feed, playback, spoken } = await openCall(window, fetch)
    firstPlayback = vi.fn(() => playback.start.mock.calls.length)
    const ask = () => { feed(8, 2000); feed(45, 0) }
    ask()
    await vi.waitFor(() => expect(finishTool).toBeTypeOf('function'))
    expect(firstPlayback).toHaveReturnedWith(1)
    expect(spoken).toEqual(['I’ll check the build session.'])
    ask()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(2))
    expect(playback.stop).toHaveBeenCalledOnce()
    finishTool(response({ text: 'The build passed.' }))
    playback.onended()
    expect(spoken).toEqual(['I’ll check the build session.', 'I hear you. Where did the mascot disappear?'])
    expect(fetch.mock.calls.some(([path]) => path === chat)).toBe(false)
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
    if (path === transcribe) return response({ text: 'What changed?' })
    if (path === threads + '/' + id + '/send') return response({ detail: 'Conversation not found.' }, 404)
    if (path === threads) return response({ id: 'new-nora-thread' })
    return response({}, 502)
  })
  try {
    const { byId, feed, status } = await openCall(window, fetch)
    expect(status()).toBe('Listening…')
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
    expect(status()).toBe('Listening…')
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

test('follows and remembers the HTTPS conversation returned for a saved call', async () => {
  const { window } = noraPage()
  const previous = '01a28e33-ace4-7292-9376-84c39e850a5a'
  const next = '01a28e33-ace4-7292-9376-84c39e850a5b'
  window.localStorage.setItem(threadKey, previous)
  const fetch = vi.fn(async path => {
    if (path === transcribe) return response({ text: 'Continue our last task.' })
    if (path === threads + '/' + previous + '/send') return response({ id: next, turn: 'turn' })
    if (path.startsWith(threads + '/' + next + '/voice-reply?')) return response({ text: 'Continuing.' })
    return response({}, 502)
  })
  try {
    const { byId, feed } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => {
      expect(window.localStorage.getItem(threadKey)).toBe(next)
      expect(byId('call-chat').getAttribute('href')).toBe('/agenthop/chat#' + next)
      expect(fetch.mock.calls.some(([path]) => path.startsWith(threads + '/' + next + '/voice-reply?'))).toBe(true)
    })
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
        { kind: 'agentMessage', text: 'I found the build log.', phase: 'commentary' },
        { kind: 'commandExecution', status: 'inProgress', command: 'npm run build' },
      ]),
    ] })
    if (path === speak) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, playback, status, spoken: speechRequests } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toBe('Working…'))
    await vi.waitFor(() => expect(fetch.mock.calls.some(([path]) => path === threads + '/existing-call')).toBe(true))
    expect(byId('call-panel').textContent).not.toMatch(/I found the build log|Running a command|npm run build|Check the build/)
    expect(byId('nora-visual').hidden).toBe(true)
    expect(byId('call-mic-status').textContent).toBe('Mic on')
    feed(8, 2000)
    expect(Number(byId('call-panel').style.getPropertyValue('--mic-level'))).toBeGreaterThan(0)
    feed(45, 0)
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    expect(sent[1]).toMatchObject({ path: threads + '/existing-call/send', text: 'By the way, check the tests too.', voice: true })
    complete = true
    await vi.waitFor(() => expect(status()).toBe('Speaking…'), { timeout: 2000 })
    expect(speechRequests.at(-1)).toBe('I checked both.')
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
    if (path === speak) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, playback, status, spoken: speechRequests } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toBe('Sending to Nora…'))
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledOnce())
    const launches = fetch.mock.calls.filter(([path]) => path === threads)
    expect(launches).toHaveLength(1)
    expect(JSON.parse(launches[0][1].body).text).toContain('check the build.')
    expect(byId('call-work-result').hidden).toBe(true)
    expect(window.localStorage.getItem(threadKey)).toBe(id)
    playback.onended()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(2))
    expect(speechRequests.at(-1)).toBe('I started a separate Codex session.')
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test.each([
  ['controller send', 'Check the mascot reference.', 'Hello, Nora.', 'I’m here. Go ahead.'],
  ['worker launch', 'Start a new session to check the mascot reference.', 'Are you here?', 'Yes, I’m here.'],
])('speaks a standalone check-in while a %s is blocked', async (blocked, oldText, greeting, answer) => {
  const { window } = noraPage()
  const oldLaunch = blocked === 'worker launch'
  const mixed = 'Hi Nora, start a new session to review the release notes.'
  const transcripts = [oldText, greeting, mixed]
  const spoken = []
  let release
  let oldSignal
  let mixedRequest
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: transcripts.shift() })
    if (path === threads && !release) {
      expect(Boolean(JSON.parse(options.body).worker)).toBe(oldLaunch)
      oldSignal = options.signal
      return new Promise(resolve => { release = resolve })
    }
    if (path === (oldLaunch ? threads : threads + '/call-id/send')) {
      mixedRequest = JSON.parse(options.body)
      expect(mixedRequest.text.endsWith(mixed)).toBe(true)
      expect(mixedRequest.worker).toBeUndefined()
      return response({ id: 'call-id', turn: 'mixed-turn' })
    }
    if (path === threads + '/call-id') return response({ state: 'active', flags: [], items: [] })
    if (path === threads + '/call-id/voice-reply?requestId=' + mixedRequest?.requestId) {
      return response({ text: 'I started a session to review the release notes.' })
    }
    if (path === speak) {
      spoken.push(JSON.parse(options.body).text)
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    if (path === workReports) return response({ reports: [] })
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, playback, status, spoken: speechRequests } = await openCall(window, fetch)
    const ask = () => { feed(8, 2000); feed(45, 0) }
    ask()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    ask()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(oldLaunch ? 2 : 1))
    expect(oldSignal.aborted).toBe(false)
    expect(spoken.slice(oldLaunch ? 1 : 0)).toEqual([answer])
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(oldLaunch ? [transcribe, speak, threads, transcribe, speak] : [transcribe, threads, transcribe, speak])

    release(response({ id: oldLaunch ? 'worker-id' : 'call-id', turn: 'old-turn' }))
    await vi.waitFor(() => {
      if (oldLaunch) expect(byId('call-work-result').hidden).toBe(true)
      else expect(window.localStorage.getItem(threadKey)).toBe('call-id')
    })
    expect(status()).toBe('Speaking…')
    expect(speechRequests.at(-1)).toBe(answer)
    feed(8, 2000)
    expect(playback.stop).toHaveBeenCalledTimes(oldLaunch ? 2 : 1)
    feed(45, 0)
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(oldLaunch ? 3 : 2))
    expect(spoken.slice(oldLaunch ? 1 : 0)).toEqual([answer, 'I started a session to review the release notes.'])
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test('Nora exchanges typed messages without opening a microphone or playing audio', async () => {
  const { window } = noraPage()
  const { document } = window
  const microphone = vi.fn()
  const audio = vi.fn()
  Object.defineProperty(window.navigator, 'mediaDevices', { value: { getUserMedia: microphone } })
  window.AudioContext = audio
  const thread = '1c185087-568b-49dd-a7c2-d04d611506bb'
  const sent = []
  window.fetch = vi.fn(async (path, options) => {
    if (path === threads && !options.method) return response({ threads: [] })
    if (path === threads || path === threads + '/' + thread + '/send') {
      sent.push(JSON.parse(options.body))
      return response({ id: thread, turn: true })
    }
    if (path.startsWith(threads + '/' + thread + '/voice-reply?')) {
      expect(path).toContain(sent.at(-1).requestId)
      if (options.method === 'POST') {
        expect(document.getElementById('nora-messages').textContent).toContain('Nora: I’ll check.')
        return response({})
      }
      if (sent.length === 2) return response({ text: 'Follow-up answered.' })
      if (path.endsWith('&phase=final')) return response({ text: '<Done & verified>' })
      return response({ opening: true, text: 'I’ll check.' })
    }
    if (path === workReports) return response({ reports: [] })
    throw new Error('Unexpected request: ' + path)
  })
  try {
    window.eval(call)
    const panel = document.getElementById('call-panel')
    const form = document.getElementById('nora-composer')
    const input = document.getElementById('nora-message')
    const log = document.getElementById('nora-messages')
    expect(panel.hidden).toBe(false)
    const startupRequests = window.fetch.mock.calls.length
    input.value = '   '
    form.requestSubmit()
    expect(window.fetch).toHaveBeenCalledTimes(startupRequests)
    input.value = '  Check the build.  '
    form.requestSubmit()
    await vi.waitFor(() => expect(log.textContent).toContain('Nora: <Done & verified>'))
    expect(log.children).toHaveLength(3)
    expect(sent[0].text).toMatch(/\n\nCheck the build\.$/)
    expect(input.value).toBe('')
    expect(document.activeElement).toBe(input)
    expect(window.localStorage.getItem(threadKey)).toBe(thread)
    input.value = 'What changed?'
    form.requestSubmit()
    await vi.waitFor(() => expect(log.textContent).toContain('Nora: Follow-up answered.'))
    expect(sent[1].text).toBe('What changed?')
    expect(panel.querySelector('#call-toggle').textContent).toBe('Start call')
    expect(microphone).not.toHaveBeenCalled()
    expect(audio).not.toHaveBeenCalled()
    expect(window.fetch.mock.calls.some(([path]) => path === speak || path === transcribe)).toBe(false)
  } finally {
    window.close()
  }
})

test('typed drawing and clear commands work silently and clear preserves focus', async () => {
  const { window } = noraPage()
  try {
    const fetch = vi.fn()
    const { byId, spoken } = await openCall(window, fetch)
    byId('nora-message').value = 'Draw a blue circle'
    byId('nora-composer').requestSubmit()
    expect(byId('nora-drawing').hidden).toBe(false)
    expect(byId('nora-canvas').querySelector('g[fill="#3667bd"] ellipse')).not.toBeNull()
    expect(byId('nora-messages').textContent).toContain('Nora: Drawing ready.')
    const form = byId('nora-composer')
    const send = form.querySelector('button')
    send.focus()
    byId('nora-message').value = 'Clear the drawing.'
    form.requestSubmit()
    expect(byId('nora-drawing').hidden).toBe(true)
    expect(byId('nora-messages').textContent).toContain('Nora: Drawing cleared.')
    expect(window.document.activeElement).toBe(send)
    expect(spoken).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    window.close()
  }
})

test('ending the voice call leaves a typed reply in progress', async () => {
  const { window } = noraPage()
  let releaseReply
  const reply = new Promise(resolve => { releaseReply = resolve })
  try {
    const fetch = vi.fn(async path => {
      if (path === threads) return response({ id: 'nora-thread', turn: true })
      if (path.startsWith(threads + '/nora-thread/voice-reply?')) return reply
      if (path === workReports) return response({ reports: [] })
      throw new Error('Unexpected request: ' + path)
    })
    const { byId, track, spoken, status } = await openCall(window, fetch)
    byId('nora-message').value = 'Summarize the build.'
    byId('nora-composer').requestSubmit()
    await vi.waitFor(() => expect(status()).toBe('Working…'))
    byId('call-toggle').click()
    expect(track.stop).toHaveBeenCalledOnce()
    releaseReply(response({ text: 'The build passed.' }))
    await vi.waitFor(() => expect(byId('nora-messages').textContent).toContain('Nora: The build passed.'))
    expect(spoken).toEqual([])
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
    const { byId, feed, status, spoken: speechRequests } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toContain('Delivery timed out.'))
    expect(sendSignal.aborted).toBe(true)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(speechRequests.at(-1)).toBe('I’m here. Go ahead.'))
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test('speaks the pushed reply without a history lookup', async () => {
  const { window } = noraPage()
  let sent
  let historySignal
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: 'How are you, Nora?' })
    if (path === threads) {
      sent = JSON.parse(options.body)
      return response({ id: 'existing-call', turn: 'current-turn' })
    }
    if (path === threads + '/existing-call') {
      historySignal = options.signal
      return new Promise(() => {})
    }
    if (path === threads + '/existing-call/voice-reply?requestId=' + sent.requestId) {
      return response({ text: 'I’m ready. How are you?' })
    }
    if (path === speak) return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, playback, spoken: speechRequests } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledOnce())
    expect(speechRequests.at(-1)).toBe('I’m ready. How are you?')
    expect(historySignal).toBeUndefined()
    expect(fetch.mock.calls.filter(([path]) => path === threads)).toHaveLength(1)
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test.each([
  'mic noise', 'barge-in', 'suspended audio', 'audio blocked', 'audio paused during playback',
  'TTS unavailable', 'bad audio', 'history error',
])(
  'handles %s when Nora answers a call question',
  async scenario => {
    const { window } = noraPage()
    const chat = threads + '/existing-call'
    window.localStorage.setItem(threadKey, 'existing-call')
    let sent
    let deliver
    const fetch = vi.fn(async (path, options) => {
      if (path === transcribe) return response({ text: 'What changed?' })
      if (path === chat + '/send') {
        sent = JSON.parse(options.body)
        return response({ id: 'existing-call', turn: 'current-turn' })
      }
      if (path.startsWith(chat + '/voice-reply?')) {
        expect(path).toBe(chat + '/voice-reply?requestId=' + sent.requestId)
        // The running backend may lack the push route. History still owns the reply.
        if (scenario !== 'history error') return response({}, 404)
        return new Promise(resolve => { deliver = () => resolve(response({ text: 'Hello!' })) })
      }
      if (path === chat) {
        if (scenario === 'history error') return response({ detail: 'Chat history unavailable.' }, 403)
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
      const { audio, byId, feed, playback, status, spoken: speechRequests } = await openCall(window, fetch)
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
      expect(speechRequests.at(-1)).toBe('Hello!')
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
      return response({ text: 'What changed?' })
    }
    if (path === chat + '/send') {
      messages.push(JSON.parse(options.body))
      return response({ id: 'existing-call', turn: 'turn-' + messages.length })
    }
    if (path.startsWith(chat + '/voice-reply?') || path === '/agenthop/chat/api/nora-work') return response({}, 404)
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
    const { byId, feed, playback, status, spoken: speechRequests } = await openCall(window, fetch)
    const ask = () => { feed(8, 2000); feed(45, 0) }
    const finishReply = async count => {
      await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(count), { timeout: 1_500 })
      expect(status()).toBe('Speaking…')
      expect(speechRequests.at(-1)).toBe(answers[count - 1])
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

test.each([
  [{ id: 'existing-call', turn: 'active', steered: true }, 'I sent the correction to the active turn.'],
  [{ queued: 'queue-id' }, 'The correction is queued.'],
])('speaks an explicit correction receipt only after AgentHop confirms it', async (receipt, spoken) => {
  const { window } = noraPage()
  const send = threads + '/existing-call/send'
  window.localStorage.setItem(threadKey, 'existing-call')
  let confirm
  const fetch = vi.fn(async (path, options) => {
    if (path === transcribe) return response({ text: 'Correction: use Thursday.' })
    if (path === send) return new Promise(resolve => { confirm = () => resolve(response(receipt)) })
    if (path === speak) {
      expect(JSON.parse(options.body).text).toBe(spoken)
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    return new Promise(() => {})
  })
  try {
    const { byId, feed, playback, spoken: speechRequests } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(confirm).toBeTypeOf('function'))
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([transcribe, send])
    confirm()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledOnce())
    expect(fetch.mock.calls.filter(([path]) => path === send)).toHaveLength(1)
    expect(speechRequests.at(-1)).toBe(spoken)
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test('prepares just the opening sentence of a medium-length reply', () => {
  const { window } = noraPage()
  try {
    window.eval(call)
    const first = 'The first set of tests passed on the laptop.'
    const next = 'The changes are ready for a wider test tomorrow.'
    expect(window.speechChunks(first + ' ' + next)).toEqual([first, next])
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
    if (path === transcribe) return response({ text: 'What changed?' })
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

test.each([
  ['How many work sessions are open right now?', false],
  ['Show me the session count.', false],
  ['Draw the sessions here.', true],
  ['Could you show the open Codex sessions as colored circles here?', true],
  ['How many decisions do you have?', false],
])('%s speaks the work count and shows circles on request', async (question, visual) => {
  const { window } = noraPage()
  const nora = '01a28e33-ace4-7292-9376-84c39e850a5a'
  window.localStorage.setItem(threadKey, nora)
  window.localStorage.setItem('agenthop.dismissed-unsaved-chats', JSON.stringify(['dismissed']))
  const overview = {
    threads: [
      { id: nora, state: 'running' },
      { id: 'build', title: 'Build tests', state: 'running' },
      { id: 'review', title: 'Review release notes', state: 'waiting' },
      { id: 'other', title: 'Plan next milestone', state: 'open' },
      { id: 'broken', title: 'Import check', state: 'error' },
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
    if (path === transcribe) return response({ text: question })
    if (path === '/agenthop/api/session-overview') return response(overview)
    if (path === speak) {
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(1) }
    }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, playback, spoken: speechRequests } = await openCall(window, fetch)
    expect(byId('call-sessions').hidden).toBe(true)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledOnce())
    playback.onended()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(2))
    expect(byId('nora-visual').hidden).toBe(!visual)
    expect(byId('call-sessions').hidden).toBe(!visual)
    expect(speechRequests.at(-1)).toBe('5 work sessions. 1 running, 1 waiting.')
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([transcribe, speak, '/agenthop/api/session-overview', speak])
    byId('call-toggle').click()
    if (!visual) return
    expect(byId('call-sessions-message').textContent).toBe('5 in Masterview')
    const list = byId('call-session-list')
    expect(list.hidden).toBe(false)
    expect(list.querySelectorAll('.call-session-circle[aria-hidden="true"]')).toHaveLength(5)
    expect([...list.children].map(row => [
      row.querySelector('.call-session-name').textContent,
      row.querySelector('.call-session-state').textContent,
    ])).toEqual([
      ['Build tests', 'Running'],
      ['Review release notes', 'Waiting'],
      ['Plan next milestone', 'Idle'],
      ['Import check', 'Error'],
      ['Codex terminal 1', 'Unlinked'],
    ])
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
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(1) }
    }
    throw new Error('Unexpected request: ' + path)
  })
  try {
    const { byId, feed, playback, spoken: speechRequests } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledOnce())
    playback.onended()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(2))
    expect(byId('call-sessions').hidden).toBe(false)
    expect(byId('call-sessions-message').textContent).toBe(message)
    expect(speechRequests.at(-1)).toBe(spoken)
    expect(byId('call-session-list').hidden).toBe(true)
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test('a visual follow-up replaces a pending overview and speaks the requested count', async () => {
  const { window } = noraPage()
  const questions = ['How many sessions are running?', 'Nora, show them here.']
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
    const { byId, feed, playback } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(inventory).toHaveBeenCalledTimes(1))
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(2))
    playback.onended()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(3))
    finishOldOverview(response({ threads: [] }))
    await oldOverview
    await vi.waitFor(() => expect(byId('call-sessions-message').textContent).toBe('1 in Masterview'))
    expect(speech.mock.calls.flat()).toEqual([
      'I’ll check which sessions are running.', 'I’ll check which sessions are running.', '1 session is running.',
    ])
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test.each([
  'No, I don’t want in a Mermaid, I want it in the window inside.',
  'No I don’t want Mermaid I want it in the window inside',
])('Nora draws from the discussion after “%s” and preserves the last valid visual', async (correction) => {
  const { window } = noraPage()
  const chat = threads + '/existing-call'
  window.localStorage.setItem(threadKey, 'existing-call')
  const requests = [
    { utterance: 'Explain the controller probes.', answer: 'Each controller probe checks its account service.' },
    { utterance: correction, answer: JSON.stringify({
      version: 1,
      shapes: [{ type: 'line', x: 240, y: 160, w: 240, h: 5, color: '#365750' }],
      labels: [{ x: 130, y: 140, text: 'Controller' }, { x: 350, y: 140, text: 'Account probe' }],
      caption: 'The controller checks each account probe.',
    }) },
    { utterance: 'Draw it inside your window.', answer: '<svg onload="throw new Error()"></svg>' },
  ]
  let turn = -1
  let sent
  const fetch = async (path, options) => {
    if (path === transcribe) return response({ text: requests[++turn].utterance })
    if (path === chat + '/send') {
      sent = JSON.parse(options.body)
      expect(sent.text).toContain(requests[turn].utterance)
      if (turn > 0) expect(sent.text).toContain('Use the discussion to resolve references')
      if (turn === 2) expect(sent.text).toContain('The controller checks each account probe.')
      return response({ id: 'existing-call', turn: 'turn-' + turn })
    }
    if (path === chat + '/voice-reply?requestId=' + sent?.requestId) {
      return response({ text: requests[turn].answer })
    }
    if (path === chat) return response({ state: 'idle', items: [] })
    if (path === speak) return { ok: true, arrayBuffer: async () => new ArrayBuffer(1) }
    if (path === workReports) return response({ reports: [] })
    throw new Error('Unexpected request: ' + path)
  }
  try {
    const { byId, feed, playback, status, spoken: speechRequests } = await openCall(window, fetch)
    const speakTurn = async (number, reply) => {
      feed(8, 2000)
      feed(45, 0)
      await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(number))
      expect(speechRequests.at(-1)).toBe(reply)
      playback.onended()
      await vi.waitFor(() => expect(status()).toBe('Listening…'))
    }
    await speakTurn(1, 'Each controller probe checks its account service.')
    expect(byId('nora-visual').hidden).toBe(true)
    await speakTurn(2, 'I drew it in this window.')
    expect(byId('nora-visual').hidden).toBe(false)
    expect(byId('call-sessions').hidden).toBe(true)
    const canvas = byId('nora-canvas')
    expect(canvas.querySelector('line')).not.toBeNull()
    expect(canvas.getAttribute('aria-label')).toContain('Controller. Account probe')
    const drawing = canvas.innerHTML
    await speakTurn(3, 'I couldn’t draw that. Ask me to draw it again.')
    expect(byId('nora-drawing-error').hidden).toBe(false)
    expect(canvas.innerHTML).toBe(drawing)
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test('opening Nora starts with an empty drawing and preserves the saved workshop and conversation', () => {
  const { window } = noraPage()
  const sceneKey = 'agenthop.nora.scene.v1'
  try {
    window.localStorage.setItem(threadKey, 'existing-call')
    window.localStorage.setItem(sceneKey, JSON.stringify({
      version: 1, caption: 'Old drawing',
      shapes: [{ type: 'triangle', x: 240, y: 160, w: 60, h: 60, color: '#365750' }],
    }))
    window.eval(call)
    window.eval(workshop)
    expect(window.document.getElementById('nora-drawing').hidden).toBe(true)
    expect(window.document.getElementById('nora-canvas').children).toHaveLength(0)
    expect(window.document.getElementById('nora-workshop-canvas').querySelectorAll('g')).toHaveLength(1)
    window.document.getElementById('nora-add').click()
    expect(window.document.getElementById('nora-workshop-canvas').querySelectorAll('g')).toHaveLength(2)
    expect(JSON.parse(window.localStorage.getItem(sceneKey)).shapes).toHaveLength(2)
    expect(window.localStorage.getItem(threadKey)).toBe('existing-call')
  } finally {
    window.close()
  }
})

test('drawing voice commands clear locally and discard delayed scenes after clear or replacement', async () => {
  const { window } = noraPage()
  const chat = threads + '/existing-call'
  const sceneKey = 'agenthop.nora.scene.v1'
  window.localStorage.setItem(threadKey, 'existing-call')
  const utterances = [
    'Draw a Java inheritance diagram.',
    'Could you update the diagram to add Cat?',
    'Draw a delayed chart.',
    'Scrape off the image.',
    'Draw another chart.',
    'Replace the drawing with a green triangle labeled Ready.',
    'Draw a red square.',
    'Nora, make it blue.',
  ]
  const captions = ['Java inheritance', 'Java inheritance with Cat', 'After clear', 'After replacement', 'Green triangle']
  const delayed = new Map()
  const sent = new Map()
  const scene = caption => response({ text: JSON.stringify({
    version: 1, caption, shapes: [{ type: 'triangle', x: 240, y: 160, w: 60, h: 60, color: '#365750' }],
  }) })
  const fetch = async (path, options) => {
    if (path === transcribe) return response({ text: utterances.shift() })
    if (path === chat + '/send') {
      const body = JSON.parse(options.body)
      expect(body.text).toContain('Return one JSON object')
      sent.set(body.requestId, captions[sent.size])
      return response({ id: 'existing-call', turn: body.requestId })
    }
    if (path.startsWith(chat + '/voice-reply?requestId=')) {
      const caption = sent.get(path.split('=').at(-1))
      if (caption.startsWith('After ')) return new Promise(resolve => delayed.set(caption, () => resolve(scene(caption))))
      return scene(caption)
    }
    if (path === speak) return { ok: true, arrayBuffer: async () => new ArrayBuffer(1) }
    if (path === workReports) return response({ reports: [] })
    throw new Error('Unexpected request: ' + path)
  }
  try {
    const { byId, feed, status, playback } = await openCall(window, fetch)
    const canvas = byId('nora-canvas')
    const utter = () => { feed(8, 2000); feed(45, 0) }
    const expectDrawing = async caption => vi.waitFor(() => expect(canvas.getAttribute('aria-label')).toBe(caption))

    utter()
    await expectDrawing('Java inheritance')
    utter()
    await expectDrawing('Java inheritance with Cat')
    utter()
    await vi.waitFor(() => expect(delayed.has('After clear')).toBe(true))
    const playCount = playback.start.mock.calls.length
    utter()
    await vi.waitFor(() => expect(status()).toBe('Drawing cleared.'))
    expect(sent.size).toBe(3)
    expect(playback.start).toHaveBeenCalledTimes(playCount)
    expect(byId('nora-drawing').hidden).toBe(true)
    expect(canvas.children).toHaveLength(0)
    expect(window.localStorage.getItem(sceneKey)).toBeNull()

    delayed.get('After clear')()
    utter()
    await vi.waitFor(() => expect(delayed.has('After replacement')).toBe(true))
    expect(byId('nora-drawing').hidden).toBe(true)
    utter()
    await expectDrawing('Green triangle')
    delayed.get('After replacement')()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(canvas.getAttribute('aria-label')).toBe('Green triangle')
    expect(window.localStorage.getItem(sceneKey)).toBeNull()
    utter()
    await expectDrawing('red square')
    utter()
    await expectDrawing('blue square')
    expect(canvas.querySelector('g').getAttribute('fill')).toBe('#3667bd')
    expect(sent.size).toBe(5)
    expect(byId('call-toggle').textContent).toBe('End call')
  } finally {
    window.close()
  }
})
