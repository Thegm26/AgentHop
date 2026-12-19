const toggle = document.getElementById('call-toggle');
const panel = document.getElementById('call-panel');
const status = document.getElementById('call-status');
const meter = document.getElementById('call-meter');
const mute = document.getElementById('call-mute');
const interrupt = document.getElementById('call-interrupt');
const chat = document.getElementById('call-chat');
const you = document.getElementById('call-you');
const reply = document.getElementById('call-reply');
const threads = '/agenthop/chat/api/threads';
const opening = 'We are on a voice call in AgentHop Masterview. Your name is Nora. Coordinate Codex sessions from Masterview. Create, send to, or stop sessions only when I ask. Treat discussion as conversation. Reply in short, natural, plain speech. Ask a short question if my intent or target is unclear. My first utterance follows.\n\n';
const threadKey = 'agenthop.nora.thread';
const pauseFrames = 45;
const trailingFrames = 10;
const voiceThreshold = 32768 * .012;
let call;
let noraThread;
let micLevel = 0;

try { noraThread = window.sessionStorage.getItem(threadKey); } catch { /* Storage is optional. */ }

function showThread(id) {
  chat.hidden = !id;
  if (id) chat.href = '/agenthop/chat#' + id;
}

function rememberThread(id) {
  noraThread = id;
  try {
    if (id) window.sessionStorage.setItem(threadKey, id);
    else window.sessionStorage.removeItem(threadKey);
  } catch { /* Keep the conversation in memory if storage is blocked. */ }
  showThread(id);
}

function showLevel(level) {
  if (level === micLevel) return;
  micLevel = level;
  meter.style.setProperty('--mic-level', level);
}

function showState(state, message) {
  panel.dataset.callState = state;
  if (state !== 'listening') showLevel(0);
  if (status.textContent !== message) status.textContent = message;
}

function show(element, text) {
  element.textContent = text;
  element.hidden = !text;
}

function resetSpeech(current) {
  current.frames = [];
  current.voiced = 0;
  current.quiet = 0;
}

function finish(message = 'Call ended.') {
  if (!call) return;
  const current = call;
  call = undefined;
  current.abort.abort();
  stopSpeaking(current);
  current.mic?.disconnect();
  current.stream?.getTracks().forEach(track => track.stop());
  current.audio?.close().catch(() => {});
  toggle.textContent = 'Talk to Nora';
  toggle.removeAttribute('data-active');
  mute.disabled = true;
  mute.hidden = true;
  showState('idle', message);
}

function listen(current, message = 'Listening…') {
  if (call !== current) return;
  resetSpeech(current);
  current.phase = 'listening';
  showState(current.muted ? 'idle' : 'listening', current.muted ? 'Mic muted' : message);
}

async function request(current, path, options = {}) {
  const response = await fetch(path, {...options, signal: current.abort.signal, cache: 'no-store'});
  if (!response.ok) {
    const result = await response.json().catch(() => ({}));
    throw Object.assign(new Error(result?.detail || 'AgentHop could not complete the request.'), {status: response.status});
  }
  return response.json();
}

function wav(frames, sampleRate) {
  const length = frames.reduce((sum, frame) => sum + frame.length * 2, 0);
  const header = new DataView(new ArrayBuffer(44));
  header.setUint32(0, 0x52494646); // RIFF
  header.setUint32(4, length + 36, true);
  header.setUint32(8, 0x57415645); // WAVE
  header.setUint32(12, 0x666d7420); // fmt
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true);
  header.setUint16(22, 1, true);
  header.setUint32(24, sampleRate, true);
  header.setUint32(28, sampleRate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  header.setUint32(36, 0x64617461); // data
  header.setUint32(40, length, true);
  return new Blob([header, ...frames], {type: 'audio/wav'});
}

function stopSpeaking(current) {
  const speech = current.speech;
  if (!speech) return;
  current.speech = null;
  speech.abort.abort();
  if (document.activeElement === interrupt) {
    (call === current ? mute : toggle).focus();
  }
  interrupt.hidden = true;
}

function speechChunks(text) {
  const spoken = Array.from(text).slice(0, 800).join('');
  if (spoken.length < 140 || !Intl.Segmenter || spoken.includes('`') || spoken.includes('](') || /https?:\/\//i.test(spoken)) return [spoken];
  const chunks = [];
  let chunk = '';
  for (const {segment} of new Intl.Segmenter('en', {granularity: 'sentence'}).segment(spoken)) {
    if (chunk.trim().length >= 32) {
      chunks.push(chunk.trim());
      chunk = '';
    }
    chunk += segment;
  }
  if (chunk.trim()) chunks.push(chunk.trim());
  return chunks;
}

function prepareSpeech(current, speech, text) {
  const prepared = {ready: false};
  prepared.audio = (async () => {
    const response = await fetch('/agenthop/chat/api/speak', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({text}),
      signal: speech.abort.signal,
      cache: 'no-store',
    });
    if (!response.ok) throw new Error('Speech generation failed.');
    return current.audio.decodeAudioData(await response.arrayBuffer());
  })();
  const settle = () => { prepared.ready = true; };
  prepared.audio.then(settle, settle);
  return prepared;
}

function playSpeech(current, speech, audio) {
  return new Promise(resolve => {
    const signal = speech.abort.signal;
    const playback = current.audio.createBufferSource();
    playback.buffer = audio;
    playback.connect(current.audio.destination);
    const done = () => {
      signal.removeEventListener('abort', stop);
      playback.disconnect();
      resolve();
    };
    const stop = () => {
      playback.onended = null;
      playback.stop();
      done();
    };
    playback.onended = done;
    playback.start();
    signal.addEventListener('abort', stop, {once: true});
  });
}

async function speak(current, text) {
  const speech = {abort: new AbortController()};
  current.speech = speech;
  show(reply, 'Nora: ' + text);
  current.phase = 'speaking';
  interrupt.hidden = false;
  const chunks = speechChunks(text);
  let message = 'Listening…';
  try {
    let prepared = prepareSpeech(current, speech, chunks[0]);
    for (let index = 0; index < chunks.length; index++) {
      if (!prepared.ready) showState('thinking', index ? 'Preparing the next part…' : 'Preparing spoken reply…');
      const audio = await prepared.audio;
      if (current.speech !== speech) return;
      showState('speaking', 'Speaking…');
      const playing = playSpeech(current, speech, audio);
      if (index + 1 < chunks.length) prepared = prepareSpeech(current, speech, chunks[index + 1]);
      await playing;
      if (current.speech !== speech) return;
    }
  } catch {
    message = 'Voice playback unavailable. Reply shown below.';
  }
  if (current.speech !== speech) return;
  stopSpeaking(current);
  listen(current, message);
}

async function waitForReply(current, requestId, sentText) {
  const expires = Date.now() + 300_000;
  let failures = 0;
  while (call === current && Date.now() < expires) {
    let page;
    try {
      page = await request(current, threads + '/' + current.thread);
      if (call !== current) return;
      failures = 0;
    } catch (error) {
      if (call !== current) return;
      if (!(error instanceof TypeError || error.status === 408 || error.status === 429 || error.status >= 500) || ++failures > 3) throw error;
      showState('thinking', 'Reconnecting to the call…');
      await new Promise(resolve => setTimeout(resolve, 750 * failures));
      continue;
    }
    if (page.turn_error) throw new Error(page.turn_error);
    if (page.state === 'systemError' || page.read_only) throw new Error('The call chat is unavailable.');
    if (page.flags.includes('waitingOnApproval') || page.flags.includes('waitingOnUserInput')) {
      showState('idle', 'Nora needs input in the call chat.');
    } else {
      showState('thinking', 'Working…');
    }
    const start = page.items.findIndex(item =>
      item.kind === 'userMessage' && (item.client_id === requestId || item.text === sentText));
    if (start >= 0 && page.state !== 'active' && !page.refining) {
      const turn = page.items.slice(start + 1);
      const next = turn.findIndex(item => item.kind === 'userMessage');
      const last = (next < 0 ? turn : turn.slice(0, next)).findLast(item => item.kind === 'agentMessage');
      if (last?.text) return last.text;
    }
    await new Promise(resolve => setTimeout(resolve, 850));
  }
  if (call === current) throw new Error('Reply timed out. Check the call chat.');
}

async function sendSpeech(current) {
  current.phase = 'transcribing';
  showState('thinking', 'Transcribing…');
  const end = current.frames.length - Math.max(0, current.quiet - trailingFrames);
  const body = wav(current.frames.slice(0, end), current.audio.sampleRate);
  resetSpeech(current);
  let text;
  try {
    ({text} = await request(current, '/agenthop/chat/api/transcribe', {method: 'POST', body}));
  } catch (error) {
    if (call === current) listen(current, error.message + ' Speak again to retry.');
    return;
  }
  try {
    if (call !== current) return;
    if (!text) {
      listen(current);
      return;
    }
    show(you, 'You: ' + text);
    status.textContent = 'Sending to Nora…';
    const requestId = crypto.randomUUID();
    const sentText = current.thread ? text : opening + text;
    const result = await request(current, threads + (current.thread ? '/' + current.thread + '/send' : ''), {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({text: sentText, requestId, voice: true}),
    });
    if (call !== current) return;
    if (result.cancelled) {
      listen(current);
      return;
    }
    if (!current.thread) {
      current.thread = result.id;
      rememberThread(current.thread);
    }
    const answer = await waitForReply(current, requestId, sentText);
    if (call === current) await speak(current, answer);
  } catch (error) {
    if (call !== current) return;
    if (error.status === 404 && current.thread) {
      current.thread = undefined;
      rememberThread(undefined);
      listen(current, 'Previous conversation unavailable. Speak again to start fresh.');
      return;
    }
    finish(error.message);
  }
}

function onFrame(current, frame) {
  if (call !== current || current.phase !== 'listening' || current.muted) return;
  const rms = Math.sqrt(frame.reduce((sum, sample) => sum + sample * sample, 0) / frame.length);
  const level = Math.min(1, Math.max(0, (rms - voiceThreshold) / (32768 * .12)));
  showLevel(Math.round(level * 12) / 12);
  current.frames.push(frame);
  if (rms > voiceThreshold) {
    current.voiced++;
    current.quiet = 0;
  } else if (current.voiced) {
    current.quiet++;
  } else if (current.frames.length > 10) {
    current.frames.shift();
  }
  if (current.quiet < pauseFrames && current.frames.length < current.maxFrames) return;
  if (current.voiced >= 8) void sendSpeech(current);
  else resetSpeech(current);
}

async function start() {
  const Audio = window.AudioContext || window.webkitAudioContext;
  panel.hidden = false;
  toggle.setAttribute('aria-expanded', 'true');
  if (!navigator.mediaDevices?.getUserMedia || !Audio) {
    status.textContent = 'This browser does not support voice calls.';
    return;
  }
  const current = {abort: new AbortController(), thread: noraThread};
  call = current;
  toggle.textContent = 'End call';
  toggle.setAttribute('data-active', '');
  mute.textContent = 'Mute mic';
  mute.hidden = false;
  mute.disabled = true;
  showThread(current.thread);
  show(you, '');
  show(reply, '');
  showState('idle', 'Waiting for microphone…');
  try {
    current.audio = new Audio();
    const frameBytes = 2 * Math.round(current.audio.sampleRate / 50);
    current.maxFrames = Math.min(1000, Math.floor((4 * 1024 * 1024 - 44) / frameBytes));
    await current.audio.resume();
    if (call !== current) return;
    const stream = await navigator.mediaDevices.getUserMedia({audio: {
      channelCount: 1, echoCancellation: true, noiseSuppression: true,
    }});
    if (call !== current) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    current.stream = stream;
    await current.audio.audioWorklet.addModule('/agenthop/call-mic.mjs');
    if (call !== current) return;
    current.mic = new AudioWorkletNode(current.audio, 'call-mic');
    current.mic.port.onmessage = event => onFrame(current, event.data);
    current.audio.createMediaStreamSource(stream).connect(current.mic);
    current.mic.connect(current.audio.destination);
    stream.getAudioTracks()[0].addEventListener('ended', () => {
      if (call === current) finish('Microphone disconnected.');
    });
    mute.disabled = false;
    listen(current);
  } catch (error) {
    if (call === current) finish(error.name === 'NotAllowedError' ? 'Allow microphone access and start the call again.' : 'Could not open the microphone.');
  }
}

toggle.addEventListener('click', () => {
  if (call) finish();
  else void start();
});
mute.addEventListener('click', () => {
  call.muted = !call.muted;
  call.stream.getAudioTracks().forEach(track => { track.enabled = !call.muted; });
  mute.textContent = call.muted ? 'Unmute mic' : 'Mute mic';
  if (call.phase === 'listening') listen(call);
});
interrupt.addEventListener('click', () => {
  if (!call?.speech) return;
  stopSpeaking(call);
  listen(call);
});
window.addEventListener('pagehide', () => finish());
toggle.hidden = false;
