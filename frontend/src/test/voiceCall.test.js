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
const threadKey = 'agenthop.nora.thread'

function noraPage() {
  return new JSDOM(board, { runScripts: 'outside-only', url: 'https://agenthop.test/agenthop/?view=nora' })
}

async function openCall(window, fetch, audioState = 'running') {
  const { document } = window
  const playback = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() }
  const track = { addEventListener: vi.fn(), stop: vi.fn() }
  let microphone
  window.fetch = fetch
  window.AudioContext = class {
    state = audioState
    sampleRate = 48000
    audioWorklet = { addModule: async () => {} }
    resume = async () => {}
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

  return { byId, feed, playback, status }
}

function response(body, status = 200) {
  return { ok: status < 400, status, json: async () => body }
}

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

test('work reports wait for Nora’s reply, can be interrupted, and survive a lost acknowledgement', async () => {
  const { window } = noraPage()
  const setTimeout = window.setTimeout.bind(window)
  window.setTimeout = (fn, delay) => setTimeout(fn, delay === 1500 ? 25 : delay)
  const speech = []
  let launch
  let releaseReply
  const replyWaiting = new Promise(resolve => { releaseReply = resolve })
  const reports = [{ id: 1, thread: 'worker-id', label: 'Update the guide',
    text: 'I updated the guide.', status: 'completed' }]
  const fetch = vi.fn(async (path, options) => {
    if (path === workReports) {
      return options.method === 'POST' ? response({}, 503) : response({ reports: launch ? reports : [] })
    }
    if (path === transcribe) return response({ text: 'Update the guide.' })
    if (path === threads) {
      launch = { request: JSON.parse(options.body), scope: options.headers['X-AgentHop-Nora'] }
      return response({ id: 'existing-call' })
    }
    if (path === threads + '/existing-call') {
      await replyWaiting
      return response({ state: 'idle', flags: [], items: [
        { kind: 'userMessage', client_id: launch.request.requestId },
        { kind: 'agentMessage', phase: 'final_answer', text: 'I started the work.' },
      ] })
    }
    if (path === speak) {
      speech.push(JSON.parse(options.body).text)
      return { ok: true, arrayBuffer: async () => new ArrayBuffer(0) }
    }
    throw new Error('Unexpected request: ' + path)
  })

  try {
    const { byId, feed, playback, status } = await openCall(window, fetch)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(fetch.mock.calls.some(([path, options]) =>
      path === workReports && options.headers['X-AgentHop-Nora'] === launch?.scope)).toBe(true))
    expect(speech).toEqual([])
    releaseReply()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(1))
    expect(speech).toEqual(['I started the work.'])
    playback.onended()
    await vi.waitFor(() => expect(playback.start).toHaveBeenCalledTimes(2))
    expect(speech[1]).toBe('Codex update. I updated the guide.')
    expect(byId('call-handoffs').querySelector('a').getAttribute('href')).toBe('/agenthop/chat#worker-id')
    byId('call-interrupt').click()
    expect(playback.stop).toHaveBeenCalledOnce()
    byId('call-toggle').click()
    byId('call-toggle').click()
    await vi.waitFor(() => expect(status()).toBe('Resumed. Listening…'))
    await vi.waitFor(() => expect(fetch.mock.calls.filter(([path, options]) =>
      path === workReports && options.method === 'POST').length).toBeGreaterThan(1))
    expect(speech).toHaveLength(2)
    expect(byId('call-handoffs').children).toHaveLength(1)
  } finally {
    window.close()
  }
})

test('shows a restored work report when the browser suspends audio', async () => {
  const { window } = noraPage()
  const setTimeout = window.setTimeout.bind(window)
  window.setTimeout = (fn, delay) => setTimeout(fn, delay === 1500 ? 25 : delay)
  window.localStorage.setItem('agenthop.nora.work', 'saved-scope:0')
  let releaseReport
  const ready = new Promise(resolve => { releaseReport = resolve })
  const fetch = vi.fn(async (path, options) => {
    expect(path).toBe(workReports)
    expect(options.headers['X-AgentHop-Nora']).toBe('saved-scope')
    await ready
    return response(options.method === 'POST' ? { ok: true } : {
      reports: [{ id: 2, thread: 'worker-id', label: 'Publish the report',
        text: 'Codex needs approval to continue.', status: 'waitingOnApproval' }],
    })
  })
  try {
    const { byId, playback, status } = await openCall(window, fetch, 'suspended')
    releaseReport()
    await vi.waitFor(() => expect(byId('call-handoffs').textContent)
      .toBe('Publish the report · Codex needs approval to continue.'))
    expect(status()).toBe('Voice playback unavailable. Update shown below.')
    expect(playback.start).not.toHaveBeenCalled()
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
    const level = () => Number(byId('call-meter').style.getPropertyValue('--mic-level'))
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
    expect(Number(byId('call-meter').style.getPropertyValue('--mic-level'))).toBeGreaterThan(0)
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
