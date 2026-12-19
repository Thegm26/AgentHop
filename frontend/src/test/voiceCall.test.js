import { readFileSync } from 'node:fs'
import { JSDOM } from 'jsdom'
import { expect, test, vi } from 'vitest'

const board = readFileSync('../scripts/agenthop_phone/index.html', 'utf8')
const call = readFileSync('../scripts/agenthop_phone/call.mjs', 'utf8')
const transcribe = '/agenthop/chat/api/transcribe'
const speak = '/agenthop/chat/api/speak'
const threads = '/agenthop/chat/api/threads'

async function openCall(window, fetch) {
  const { document } = window
  const playback = { connect: vi.fn(), disconnect: vi.fn(), start: vi.fn(), stop: vi.fn() }
  const track = { addEventListener: vi.fn(), stop: vi.fn() }
  let microphone
  window.fetch = fetch
  window.AudioContext = class {
    sampleRate = 48000
    audioWorklet = { addModule: async () => {} }
    resume = async () => {}
    close = async () => {}
    decodeAudioData = async () => ({})
    createMediaStreamSource = () => ({ connect: vi.fn() })
    createBufferSource = () => playback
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
  byId('call-toggle').click()
  await vi.waitFor(() => expect(status()).toBe('Listening…'))

  function feed(count, level) {
    const data = new Int16Array(960).fill(level)
    for (let frame = 0; frame < count; frame++) microphone.onmessage({ data })
  }

  return { byId, feed, playback, status }
}

function response(body, status = 200) {
  return { ok: status < 400, status, json: async () => body }
}

test('preserves ordinary pauses and resumes listening after a transcription error', async () => {
  const { window } = new JSDOM(board, { runScripts: 'outside-only' })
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

test('shows microphone activity only while listening with the microphone on', async () => {
  const { window } = new JSDOM(board, { runScripts: 'outside-only' })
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

test('rejoins the stored Nora conversation and recovers after it is deleted', async () => {
  const { window } = new JSDOM(board, { runScripts: 'outside-only', url: 'https://agenthop.test/' })
  const id = '01a28e33-ace4-7292-9376-84c39e850a5a'
  const key = 'agenthop.nora.thread'
  window.sessionStorage.setItem(key, id)
  const fetch = vi.fn(async path => {
    if (path === transcribe) return response({ text: 'Hello Nora.' })
    if (path === threads + '/' + id + '/send') return response({ detail: 'Conversation not found.' }, 404)
    if (path === threads) return response({ id: 'new-nora-thread' })
    return response({}, 502)
  })
  try {
    const { byId, feed, status } = await openCall(window, fetch)
    expect(byId('call-chat').getAttribute('href')).toBe('/agenthop/chat#' + id)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(status()).toContain('Speak again to start fresh.'))
    expect(window.sessionStorage.getItem(key)).toBeNull()
    expect(byId('call-chat').hidden).toBe(true)
    feed(8, 2000)
    feed(45, 0)
    await vi.waitFor(() => expect(window.sessionStorage.getItem(key)).toBe('new-nora-thread'))
    expect(fetch.mock.calls.map(([path]) => path).slice(0, 4)).toEqual([
      transcribe, threads + '/' + id + '/send', transcribe, threads,
    ])
    byId('call-toggle').click()
  } finally {
    window.close()
  }
})

test.each(['preparing', 'playing'])('interrupts a %s reply and keeps the same call', async phase => {
  const { window } = new JSDOM(board, { runScripts: 'outside-only' })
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
    expect(replyAudioSignal.aborted).toBe(true)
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
  const { window } = new JSDOM(board, { runScripts: 'outside-only' })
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
  const { window } = new JSDOM(board, { runScripts: 'outside-only' })
  try {
    window.eval(call)
    const answer = 'The changes are ready for a wider test. ' + markup
      + ' I’ll check the second example before marking the work as complete. That will give us time to compare the results.'
    expect(window.speechChunks(answer)).toEqual([answer])
  } finally {
    window.close()
  }
})
