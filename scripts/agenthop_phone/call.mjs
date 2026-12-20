const toggle = document.getElementById('call-toggle');
const panel = document.getElementById('call-panel');
const status = document.getElementById('call-status');
const micStatus = document.getElementById('call-mic-status');
const mute = document.getElementById('call-mute');
const interrupt = document.getElementById('call-interrupt');
const chat = document.getElementById('call-chat');
const composer = document.getElementById('nora-composer');
const messageInput = document.getElementById('nora-message');
const messages = document.getElementById('nora-messages');
const drawingError = document.getElementById('nora-drawing-error');
const workResult = document.getElementById('call-work-result');
const workMessage = document.getElementById('call-work-message');
const workLink = document.getElementById('call-work-link');
const workHistory = document.getElementById('nora-work-history');
const workHistoryList = document.getElementById('nora-work-history-list');
const visual = document.getElementById('nora-visual');
const drawingView = document.getElementById('nora-drawing');
const sessionView = document.getElementById('call-sessions');
const sessionMessage = document.getElementById('call-sessions-message');
const sessionList = document.getElementById('call-session-list');
const sessionStatuses = {running: 'Running', waiting: 'Waiting', open: 'Idle', error: 'Error', unlinked: 'Unlinked'};
const threads = '/agenthop/chat/api/threads';
const workReports = '/agenthop/chat/api/nora-work';
const opening = 'We are on a voice call in AgentHop Masterview. Your name is Nora. Give a short direct answer to my current utterance. When evidence or action is needed, speak one short, specific commentary sentence before using tools and follow up with the verified result. My first utterance follows.\n\n';
const textOpening = 'You are Nora in AgentHop Masterview. Give a short direct answer. When evidence or action is needed, write one short, specific commentary sentence before using tools and follow up with the verified result. My first message follows.\n\n';
const threadKey = 'agenthop.nora.thread';
const workKey = 'agenthop.nora.work';
const workHistoryKey = 'agenthop.nora.work.history';
const workPollInterval = 1500;
const pauseFrames = 45;
const trailingFrames = 10;
const voiceThreshold = 32768 * .012;
const minVoiceFrames = 8;
const pausedAudio = 'Browser audio is paused. Restart the call to try again.';
let call;
let noraThread;
let micLevel = 0;
let workScope;
let lastReport = 0;
let recentWork = [];

function restoreThread() {
  let previous;
  try { previous = window.sessionStorage.getItem(threadKey); } catch { /* The browser may block storage. */ }
  try {
    const saved = window.localStorage.getItem(threadKey);
    if (previous) {
      if (!saved) window.localStorage.setItem(threadKey, previous);
      window.sessionStorage.removeItem(threadKey);
    }
    return saved || previous;
  } catch {
    return previous || noraThread;
  }
}

noraThread = restoreThread();

function showThread(id) {
  chat.hidden = !id;
  if (id) chat.href = '/agenthop/chat#' + id;
}

function rememberThread(id) {
  noraThread = id;
  try {
    if (id) window.localStorage.setItem(threadKey, id);
    else window.localStorage.removeItem(threadKey);
  } catch {
    try {
      if (id) window.sessionStorage.setItem(threadKey, id);
      else window.sessionStorage.removeItem(threadKey);
    } catch { /* Keep the conversation in memory when storage is blocked. */ }
  }
  showThread(id);
}

function saveReportCursor() {
  for (const storage of ['localStorage', 'sessionStorage']) {
    try {
      window[storage].setItem(workKey, workScope + ':' + lastReport);
      return;
    } catch { /* Keep the cursor in memory when storage is blocked. */ }
  }
}

function restoreReports() {
  for (const storage of ['localStorage', 'sessionStorage']) {
    try {
      const [scope, cursor] = (window[storage].getItem(workKey) || '').split(':');
      if (!scope) continue;
      if (!workScope || scope === workScope) {
        workScope = scope;
        lastReport = Math.max(lastReport, Number(cursor) || 0);
      }
      break;
    } catch { /* Storage may be blocked. */ }
  }
  if (!workScope) {
    workScope = crypto.randomUUID();
    saveReportCursor();
  }
}

function showLevel(level) {
  if (level === micLevel) return;
  micLevel = level;
  panel.style.setProperty('--mic-level', level);
}

function showState(state, message) {
  panel.dataset.callState = state === 'working' ? 'thinking' : state;
  panel.dataset.noraPose = state === 'speaking' ? 'answering' : state;
  if (status.textContent !== message) status.textContent = message;
}

function showTurnState(current, state, message) {
  current.turnState = {state, message};
  showState(state, message);
}

function showMic(state) {
  panel.dataset.micState = state;
  if (state !== 'live') showLevel(0);
  show(micStatus, {live: 'Mic on', muted: 'Mic muted'}[state] || '');
}

function show(element, text) {
  if (element.textContent !== text) element.textContent = text;
  element.hidden = !text;
}

function addMessage(author, text) {
  const entry = document.createElement('p');
  const name = document.createElement('strong');
  name.textContent = author + ': ';
  entry.append(name, text);
  messages.hidden = false;
  messages.append(entry);
  messages.scrollTop = messages.scrollHeight;
}

function isTyped(current, captureId) {
  return captureId !== undefined && captureId === current.textCapture;
}

function respond(current, text, captureId, options) {
  if (isTyped(current, captureId) || !current.audio) {
    addMessage('Nora', text);
    if (!options?.onStart) listen(current);
    return Promise.resolve();
  }
  return speak(current, text, options);
}

function showVisual(view) {
  sessionView.hidden = view !== sessionView;
  drawingView.hidden = view !== drawingView;
  visual.hidden = !view;
}

function hideSessionVisual() {
  if (!sessionView.hidden) showVisual();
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
  clearTimeout(current.workPoll);
  if (current.sessionLookup) hideSessionVisual();
  closeVoice(current);
  showState('idle', message);
}

function closeVoice(current) {
  stopSpeaking(current);
  current.mic?.disconnect();
  current.stream?.getTracks().forEach(track => track.stop());
  current.audio?.close().catch(() => {});
  current.mic = current.stream = current.audio = undefined;
  current.muted = false;
  resetSpeech(current);
  toggle.textContent = 'Start call';
  toggle.removeAttribute('data-active');
  mute.disabled = true;
  mute.hidden = true;
  showMic('off');
}

function endVoice(current, message = 'Call ended.') {
  if (!isTyped(current, current.utteranceId)) {
    finish(message);
    return;
  }
  closeVoice(current);
  if (!current.latest && !current.pending && !current.launches && !current.sessionLookup) listen(current, message);
}

function listen(current, message = 'Listening…') {
  if (call !== current) return;
  if (!current.audio) {
    showState('idle', message === 'Listening…' ? 'Ready for your message' : message);
    return;
  }
  showState(current.muted ? 'idle' : 'listening', current.muted && message === 'Listening…' ? 'Idle' : message);
}

async function bounded(signal, milliseconds, message, operation) {
  const abort = new AbortController();
  const cancel = () => abort.abort(signal.reason);
  if (signal.aborted) cancel();
  else signal.addEventListener('abort', cancel, {once: true});
  const timer = setTimeout(() => abort.abort(Object.assign(new Error(message), {status: 408})), milliseconds);
  let rejectOnAbort;
  const stopped = new Promise((_, reject) => {
    rejectOnAbort = () => reject(abort.signal.reason);
    if (abort.signal.aborted) rejectOnAbort();
    else abort.signal.addEventListener('abort', rejectOnAbort, {once: true});
  });
  try {
    return await Promise.race([operation(abort.signal), stopped]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    abort.signal.removeEventListener('abort', rejectOnAbort);
  }
}

function request(current, path, {signal = current?.abort.signal || new AbortController().signal, ...options} = {}) {
  const transcription = path.endsWith('/transcribe');
  const replyWait = path.includes('/voice-reply?');
  const message = options.method === 'POST' && !transcription
    ? 'Delivery timed out. Check AgentHop before repeating the request.'
    : 'AgentHop did not respond in time.';
  const timeout = transcription ? 35_000 : replyWait ? 28_000 : 12_000;
  return bounded(signal, timeout, message, async signal => {
    const response = await fetch(path, {...options, signal, cache: 'no-store'});
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw Object.assign(new Error(result?.detail || 'AgentHop could not complete the request.'), {status: response.status});
    }
    return response.json();
  });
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
  if (spoken.length < 80 || !Intl.Segmenter || spoken.includes('`') || spoken.includes('](') || /https?:\/\//i.test(spoken)) return [spoken];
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

function prepareSpeech(current, speech, text, timeout = 12_000) {
  const prepared = {ready: false};
  prepared.audio = bounded(speech.abort.signal, timeout, 'Speech generation timed out.', async signal => {
    const response = await fetch('/agenthop/chat/api/speak', {
      method: 'POST',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({text}),
      signal,
      cache: 'no-store',
    });
    if (!response.ok) {
      const {detail} = await response.json().catch(() => ({}));
      throw new Error(detail || 'Could not generate Nora’s audio.');
    }
    const bytes = await response.arrayBuffer();
    try {
      return await current.audio.decodeAudioData(bytes);
    } catch {
      throw new Error('The browser couldn’t decode Nora’s audio.');
    }
  });
  const settle = () => { prepared.ready = true; };
  prepared.audio.then(settle, settle);
  return prepared;
}

async function playSpeech(current, speech, buffer, onStart) {
  const {audio} = current;
  const {signal} = speech.abort;
  if (audio.state !== 'running') {
    try {
      await bounded(signal, 3_000, pausedAudio, () => audio.resume());
    } catch {
      throw new Error(pausedAudio);
    }
    if (audio.state !== 'running') throw new Error(pausedAudio);
  }
  if (signal.aborted) return;
  return new Promise((resolve, reject) => {
    const playback = audio.createBufferSource();
    const done = error => {
      signal.removeEventListener('abort', stop);
      audio.removeEventListener('statechange', checkAudio);
      playback.onended = null;
      playback.disconnect();
      if (error) reject(error);
      else resolve();
    };
    const stop = error => {
      playback.stop();
      done(error instanceof Error ? error : undefined);
    };
    const checkAudio = () => {
      if (audio.state !== 'running') stop(new Error(pausedAudio));
    };
    try {
      playback.buffer = buffer;
      playback.connect(audio.destination);
      playback.onended = () => done();
      playback.start();
      onStart?.();
      signal.addEventListener('abort', stop, {once: true});
      audio.addEventListener('statechange', checkAudio);
      showState('speaking', 'Speaking…');
    } catch {
      done(new Error('The browser couldn’t play Nora’s audio.'));
    }
  });
}

async function speak(current, text, {workUpdate = false, onStart, greeting = false} = {}) {
  if (!current.audio) {
    showState('answering', 'Reply ready');
    return;
  }
  stopSpeaking(current);
  const speech = {abort: new AbortController()};
  current.speech = speech;
  interrupt.hidden = false;
  const chunks = workUpdate ? [text] : speechChunks(text);
  let message = 'Listening…';
  try {
    let prepared = prepareSpeech(current, speech, chunks[0], greeting ? 3_000 : 12_000);
    for (let index = 0; index < chunks.length; index++) {
      if (!prepared.ready && !greeting) showState('thinking', index ? 'Preparing the next part…' : 'Preparing spoken reply…');
      const audio = await prepared.audio;
      if (current.speech !== speech) return;
      const playing = playSpeech(current, speech, audio, onStart);
      if (index + 1 < chunks.length) prepared = prepareSpeech(current, speech, chunks[index + 1]);
      await playing;
      if (current.speech !== speech) return;
      if (!workUpdate && index + 1 < chunks.length) {
        await deliverWorkReport(current, speech);
        if (current.speech !== speech) return;
      }
    }
  } catch (error) {
    if (!greeting) message = error.message || 'Voice playback unavailable.';
  }
  if (current.speech !== speech) return;
  stopSpeaking(current);
  if (current.latest && current.turnState && message === 'Listening…') {
    showState(current.turnState.state, current.turnState.message);
  }
  else listen(current, message);
  if (!workUpdate && !greeting) void deliverWorkReport(current).catch(() => {});
}

async function pollReply(current, requestId, sentText, signal) {
  const expires = Date.now() + 30_000;
  const watching = () => !signal.aborted && call === current && current.latest === requestId;
  let failures = 0;
  while (watching() && Date.now() < expires) {
    let page;
    try {
      page = await request(current, threads + '/' + current.thread, {signal});
      if (!watching()) return;
      failures = 0;
    } catch (error) {
      if (!watching()) return;
      if (!(error instanceof TypeError || error.status === 408 || error.status === 429 || error.status >= 500) || ++failures > 3) throw error;
      if (!current.pending) showTurnState(current, 'thinking', 'Reconnecting to the call…');
      await new Promise(resolve => setTimeout(resolve, 750 * failures));
      continue;
    }
    if (page.turn_error) throw new Error('Nora couldn’t finish that request. See conversation history for details.');
    if (page.state === 'systemError' || page.read_only) throw new Error('The call chat is unavailable.');
    if (!current.pending && !current.speech) {
      if (page.flags.includes('waitingOnApproval') || page.flags.includes('waitingOnUserInput')) {
        showTurnState(current, 'pending', 'Nora needs input in conversation history.');
      } else if (page.queue?.some(item => item.id === requestId || item.text === sentText)) {
        showTurnState(current, 'pending', 'Queued…');
      } else if (page.state === 'active' || page.refining) {
        showTurnState(current, 'working', 'Working…');
      } else {
        showTurnState(current, 'pending', 'Waiting for reply…');
      }
    }
    const start = page.items.findLastIndex(item =>
      item.kind === 'userMessage' && (item.client_id ? item.client_id === requestId : item.text === sentText));
    if (start >= 0) {
      const turn = page.items.slice(start + 1);
      const next = turn.findIndex(item => item.kind === 'userMessage');
      const items = next < 0 ? turn : turn.slice(0, next);
      const last = items.findLast(item => item.kind === 'agentMessage');
      const final = items.findLast(item => item.kind === 'agentMessage' && item.phase === 'final_answer');
      if (final?.text) return final.text;
      if (page.state !== 'active' && !page.refining && last?.text && !last.phase) return last.text;
      // Thread status and history are read separately. An idle snapshot can precede the final item.
    }
    await new Promise(resolve => setTimeout(resolve, 850));
  }
  if (watching()) throw new Error('Nora has not answered yet. Check conversation history for updates.');
}

function startOpening(current, text, captureId) {
  let release;
  const started = new Promise(resolve => { release = resolve; });
  const finished = respond(current, text, captureId, {onStart: release}).finally(release);
  return {started, finished};
}

async function waitForReply(current, requestId, sentText, receipt, captureId) {
  const path = threads + '/' + current.thread + '/voice-reply?requestId=' + requestId;
  const isCurrent = () => call === current && current.utteranceId === captureId && current.latest === requestId;
  if (receipt.turn || receipt.queued) {
    const opening = await request(current, path + (receipt.queued ? '&queued=true' : '')).catch(() => null);
    if (opening?.opening && opening.text) {
      // Suppressing an older reply still releases the tool waiting on its opening.
      const speech = isCurrent() && (isTyped(current, captureId) ||
        (current.captureId === captureId && current.voiced < minVoiceFrames))
        ? startOpening(current, opening.text, captureId) : null;
      await speech?.started;
      await request(current, path, {method: 'POST'});
      if (!isCurrent()) return;
      const final = await request(current, path + '&phase=final').catch(() => null);
      await speech?.finished;
      if (final?.text) return final.text;
    } else if (opening?.text) {
      return opening.text;
    }
  }
  if (!isCurrent()) return;
  current.replyWatch?.abort();
  const watch = new AbortController();
  current.replyWatch = watch;
  const cancel = () => watch.abort();
  current.abort.signal.addEventListener('abort', cancel, {once: true});
  try {
    return await pollReply(current, requestId, sentText, watch.signal);
  } finally {
    watch.abort();
    current.abort.signal.removeEventListener('abort', cancel);
    if (current.replyWatch === watch) current.replyWatch = null;
  }
}

function captureSpeech(current) {
  if (current.voiced < minVoiceFrames) {
    resetSpeech(current);
    return;
  }
  const end = current.frames.length - Math.max(0, current.quiet - trailingFrames);
  const body = wav(current.frames.slice(0, end), current.audio.sampleRate);
  const captureId = ++current.captureId;
  const capturedAt = performance.now();
  if (current.sessionLookup) hideSessionVisual();
  resetSpeech(current);
  current.pending++;
  current.transcriptions = current.transcriptions.then(async () => {
    try {
      if (call !== current) return;
      if (captureId > current.presenceId) showState('thinking', 'Transcribing…');
      const {text} = await request(current, '/agenthop/chat/api/transcribe', {method: 'POST', body});
      if (call !== current || captureId < current.textCapture) return;
      if (!text) {
        if (captureId > current.presenceId && !current.latest) listen(current);
        return;
      }
      submitMessage(current, text, captureId, capturedAt);
    } catch (error) {
      if (call === current && captureId > current.presenceId) listen(current, error.message + ' Speak again to retry.');
    } finally {
      current.pending--;
      deliverReply(current);
    }
  });
}

function presenceReply(text) {
  const phrase = text.toLowerCase().replace(/[,.!?]+/g, ' ').trim().replace(/\s+/g, ' ');
  if (/^(?:nora|(?:hello|hi|hey)(?: nora)?)$/.test(phrase)) return 'I’m here. Go ahead.';
  const question = phrase.replace(/^(?:(?:hello|hi|hey)(?: nora)?|nora) /, '').replace(/ nora$/, '');
  if (/^(?:are you (?:still )?(?:here|there)|you (?:still )?(?:here|there)|can you hear me)$/.test(question)) {
    return 'Yes, I’m here.';
  }
}

function submitMessage(current, text, captureId, capturedAt) {
  const foreground = captureId > current.presenceId;
  const drawingPending = Boolean(current.drawingRequest);
  if (foreground) {
    current.utteranceId = captureId;
    current.latest = null;
    current.drawingRequest = null;
    current.replyWatch?.abort();
    show(drawingError, '');
  }
  const presence = presenceReply(text);
  if (presence) {
    if (!foreground) return;
    current.presenceId = captureId;
    void respond(current, presence, captureId);
    return;
  }
  const sessionQuery = sessionStatusRequest(text, current.lastSessionQuery);
  if (foreground) current.lastSessionQuery = sessionQuery?.filter;
  if (sessionQuery) {
    if (foreground) {
      current.presenceId = captureId;
      void showSessionOverview(current, captureId, sessionQuery);
    }
    return;
  }
  const tasks = separateTasks(text);
  if (tasks.length) {
    if (foreground) {
      current.presenceId = captureId;
      void handOffWork(current, tasks, captureId);
    }
    return;
  }
  const surface = /\bshape (?:workshop|scene)\b/i.test(text) ? 'workshop' : 'drawing';
  const drawing = {text, prompt: '', capturedAt, pending: drawingPending, surface};
  if (foreground) {
    panel.dispatchEvent(new CustomEvent('nora:' + surface + '-request', {detail: drawing}));
    if (drawing.localStatus) {
      current.readyReply = null;
      if (isTyped(current, captureId)) addMessage('Nora', drawing.localStatus);
      listen(current, drawing.localStatus);
      return drawing.cleared;
    }
    if (drawing.prompt) current.drawingRequest = drawing;
  }
  current.pending++;
  current.outgoing = current.outgoing.then(async () => {
    try {
      if (call !== current || (drawing.prompt && current.drawingRequest !== drawing)) return;
      await sendMessage(current, drawing.prompt || text, captureId, drawing.prompt ? drawing : null);
    } finally {
      current.pending--;
      deliverReply(current);
    }
  });
}

function sessionStatusRequest(text, previousQuery) {
  const command = text.toLowerCase().trim().replace(/^(?:(?:hey nora|nora|please|no|actually|i meant)[,\s]+)+/, '')
    .replace(/[.!?]+$/, '').replace(/,? please$/, '').replace(/(?: in master\s?view| right now)+$/, '')
    .replace(/^(?:can|could) you /, '').replace(/^(?:show|tell) me (?=how many )/, '');
  const question = command.replace(/,? and (?:draw|show)(?: me)? them here$/, '');
  const drawCount = question !== command;
  // Accept the observed transcription of this exact session-count question.
  if (question === 'how many decisions do you have') return {filter: 'all', visual: drawCount};
  const count = question.match(/^how many (?:(running|waiting|idle|open|active) )?(?:work |codex )?sessions?(?: (?:do (?:i|we|you) have|are(?: there| we)?))?(?: (running|waiting|idle|open|active))?$/);
  if (count) {
    const state = count[1] || count[2];
    return {filter: {idle: 'open', running: 'running', waiting: 'waiting'}[state] || 'all', visual: drawCount};
  }
  const subject = command.replace(/^(?:draw |show(?: me)? |give me |what(?:'s| is) (?:the )?status of )/, '')
    .replace(/(?: (?:as|with) (?:colored )?circles| here| in (?:this|your) window)+$/, '')
    .replace(/^(?:a view of )?(?:my |our |the )?/, '');
  if (subject === 'them' && previousQuery && /^(?:draw|show)\b/.test(command)) {
    return {filter: previousQuery, visual: true};
  }
  const statusRequest = /^(?:work |codex )?session (?:count|status|overview)$/.test(subject);
  if (statusRequest || /^(?:active |open )?(?:work |codex )?sessions$/.test(subject)) {
    const visual = /^draw\b|\b(?:view|circles)\b/.test(command) || (!statusRequest && /^show\b/.test(command));
    return {filter: 'all', visual};
  }
  return null;
}

function renderSessionOverview(message, sessions = []) {
  const items = sessions.map(({title, state}) => {
    const row = document.createElement('li');
    const dot = document.createElement('span');
    const name = document.createElement('span');
    const label = document.createElement('span');
    row.dataset.state = state;
    dot.className = 'call-session-circle';
    dot.setAttribute('aria-hidden', 'true');
    name.className = 'call-session-name';
    name.textContent = title;
    label.className = 'call-session-state';
    label.textContent = sessionStatuses[state];
    row.append(dot, name, label);
    return row;
  });
  sessionList.replaceChildren(...items);
  sessionList.hidden = !items.length;
  showVisual(sessionView);
  sessionMessage.textContent = message;
}

async function showSessionOverview(current, captureId, {filter, visual}) {
  current.sessionLookup = captureId;
  const latest = () => call === current && current.utteranceId === captureId;
  const question = {running: 'which sessions are running', waiting: 'which sessions are waiting',
    open: 'which sessions are open', error: 'which sessions have errors', unlinked: 'which terminals are unlinked'};
  const opening = startOpening(current, 'I’ll check ' + (question[filter] || 'the work sessions in Masterview') + '.', captureId);
  try {
    let spoken;
    try {
      await opening.started;
      // Let an in-flight call creation publish its private thread ID before counting.
      if (!current.thread) await current.outgoing;
      if (!latest()) return;
      const {threads: rows, unlinked_terminals: terminals = []} = await request(current, '/agenthop/api/session-overview');
      if (!latest()) return;
      const privateThreads = new Set([current.thread, restoreThread()]);
      let dismissed = [];
      try {
        const saved = JSON.parse(window.localStorage.getItem('agenthop.dismissed-unsaved-chats'));
        if (Array.isArray(saved)) dismissed = saved;
      } catch { /* Masterview storage is optional. */ }
      const counts = {running: 0, waiting: 0, open: 0, error: 0, unlinked: 0};
      const active = new Map();
      for (const row of rows) {
        if (privateThreads.has(row.id) || row.archived || row.archived_in_agenthop || row.parent || row.is_agent ||
            row.empty_failed_chat || dismissed.includes(row.id) || !Object.hasOwn(counts, row.state)) continue;
        active.set(row.id, {title: row.title?.trim() || 'Untitled conversation', state: row.state});
      }
      const sessions = [...active.values()];
      for (const {pid, tty, last_requested_thread: hint} of terminals) {
        if (hint && (privateThreads.has(hint) || active.has(hint))) continue;
        sessions.push({title: tty ? `Codex terminal · ${tty}` : `Codex terminal ${pid}`, state: 'unlinked'});
      }
      for (const {state} of sessions) counts[state]++;
      const total = sessions.length;
      if (visual) {
        const shown = filter === 'all' ? sessions : sessions.filter(session => session.state === filter);
        const message = shown.length ? `${shown.length} in Masterview`
          : total ? 'No matching work sessions in Masterview.' : 'No work sessions in Masterview.';
        renderSessionOverview(message, shown);
      }
      spoken = !total ? 'There are no work sessions in Masterview.'
        : Object.hasOwn(counts, filter) ? `${counts[filter]} ${counts[filter] === 1 ? 'session is' : 'sessions are'} ${sessionStatuses[filter].toLowerCase()}.`
        : `${total} work ${total === 1 ? 'session' : 'sessions'}. ${counts.running} running, ${counts.waiting} waiting.`;
    } catch {
      if (!latest()) return;
      spoken = 'I couldn’t read the work sessions in Masterview.';
      if (visual) renderSessionOverview('Masterview unavailable. Ask again to retry.');
    }
    await opening.finished;
    if (latest() && (!current.voiced || isTyped(current, captureId))) void respond(current, spoken, captureId);
  } finally {
    if (current.sessionLookup === captureId) current.sessionLookup = null;
  }
}

function separateTasks(text) {
  const command = text.trim().replace(/^(?:(?:nora|by the way|please)[,\s]+)*/i, '');
  const batch = command.match(/^(?:open|start|create|launch|spawn)\s+(?:new |separate )?(?:codex )?sessions\s*(?:for\s+|:\s*)(.*)$/is);
  if (batch) return batch[1].split(/[;\n]+/).map(task => task.trim()).filter(Boolean);
  const start = /^(?:open|start|create|launch|spawn)\s+(?:up\s+)?(?:a\s+)?(?:new|another|separate)\s+(?:codex\s+)?(?:session|chat|task|one)\b\s*(?:to\s+|and\s+|for\s+|[,:]\s*)/i;
  const inSeparate = /^in\s+(?:a\s+)?(?:new|another|separate)\s+(?:codex\s+)?(?:session|chat)\b[,:]?\s+/i;
  const prefix = command.match(start) || command.match(inSeparate);
  const task = prefix && command.slice(prefix[0].length).trim();
  return task ? [task] : [];
}

function postVoice(current, path, text, requestId, worker = false) {
  return request(current, path, {
    method: 'POST', headers: {'Content-Type': 'application/json', 'X-AgentHop-Nora': workScope},
    body: JSON.stringify({text, requestId, voice: true, ...(worker ? {worker} : {})}),
  });
}

async function handOffWork(current, tasks, captureId) {
  const purpose = tasks[0].replace(/[.!?]+$/, '').split(/[,;.!?]/, 1)[0].split(/\s+/).slice(0, 9).join(' ');
  const opening = startOpening(current, tasks.length === 1
    ? 'I’ll ask a separate Codex session to ' + purpose + '.'
    : 'I’ll request separate Codex sessions for those ' + tasks.length + ' tasks.', captureId);
  current.launches++;
  try {
    await opening.started;
    if (call !== current) return;
    if (tasks.length === 1) {
      await startSeparateWork(current, tasks[0], captureId, opening.finished);
    } else {
      let confirmed = 0;
      for (const task of tasks) {
        if (call !== current) return;
        if (await startSeparateWork(current, task, captureId)) confirmed++;
      }
      await opening.finished;
      if (call === current) announceHandoff(current, `Confirmed ${confirmed} of ${tasks.length} session requests.`, captureId);
    }
  } finally {
    current.launches--;
    void deliverWorkReport(current).catch(() => {});
  }
}

async function startSeparateWork(current, task, captureId, openingFinished) {
  try {
    const result = await postVoice(current, threads, task, crypto.randomUUID(), true);
    if (call !== current) return;
    if (openingFinished) await openingFinished;
    if (call !== current) return;
    if (!result.id) {
      if (openingFinished) announceHandoff(current, result.cancelled ? 'Session start cancelled.' : 'Session start could not be confirmed.', captureId, !result.cancelled);
      return;
    }
    const confirmation = result.turn ? 'I started a separate Codex session.'
      : result.queued ? 'The task is queued in a separate Codex session.'
      : 'I submitted the task to a separate Codex session.';
    if (openingFinished) announceHandoff(current, confirmation, captureId);
    return true;
  } catch {
    if (call !== current) return;
    if (openingFinished) await openingFinished;
    if (openingFinished && call === current) announceHandoff(current, 'I couldn’t confirm the session started. Check AgentHop before repeating the request.', captureId, true);
  }
}

function canPresentReport(current, speech) {
  return call === current && (current.mic || !current.audio) && !current.pending && !current.voiced &&
    !current.latest && !current.launches && !current.sessionLookup && (current.speech || undefined) === speech;
}

function showWorkResult(thread, text = '') {
  show(workMessage, text);
  workLink.hidden = false;
  workLink.dataset.thread = thread;
  workLink.href = '/agenthop/?session=' + encodeURIComponent(thread);
  workResult.hidden = false;
}

function restoreWorkHistory(report) {
  try {
    const saved = JSON.parse(localStorage.getItem(workHistoryKey));
    if (saved?.scope === workScope && Array.isArray(saved.reports)) recentWork = saved.reports;
  } catch { /* Keep the result visible when storage is blocked. */ }
  if (report) {
    recentWork = [report, ...recentWork.filter(item => item.id !== report.id)].slice(0, 30);
    try { localStorage.setItem(workHistoryKey, JSON.stringify({scope: workScope, reports: recentWork})); }
    catch { /* The active window can still display the history. */ }
  }
  const entries = recentWork.map(({thread, label, text}) => {
    const item = document.createElement('li');
    const link = document.createElement('a');
    link.href = '/agenthop/?session=' + encodeURIComponent(thread);
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = label;
    item.append(link, ' — ' + text);
    return item;
  });
  workHistoryList.replaceChildren(...entries);
  workHistory.hidden = !entries.length;
}

async function deliverWorkReport(current, speech) {
  if (!current.workReports?.length || !canPresentReport(current, speech)) return;
  const present = async () => {
    if (!canPresentReport(current, speech)) return;
    restoreReports();
    const headers = {'Content-Type': 'application/json', 'X-AgentHop-Nora': workScope};
    for (const report of current.workReports) {
      const {id, thread, text} = report;
      const isNew = id > lastReport;
      if (isNew) {
        showWorkResult(thread, text);
        restoreWorkHistory(report);
        if (speech) {
          try {
            const audio = await prepareSpeech(current, speech, text).audio;
            if (current.speech === speech) await playSpeech(current, speech, audio);
          } catch (error) {
            showState('speaking', error.message || 'Voice playback unavailable.');
          }
        } else {
          await respond(current, text, current.utteranceId, {workUpdate: true});
        }
        // A closed call leaves the report pending for the next call.
        if (call !== current) return;
        lastReport = id;
        saveReportCursor();
      }
      void request(current, workReports, {method: 'POST', headers, body: JSON.stringify({id})}).catch(() => {});
      current.workReports = current.workReports.filter(update => update.id !== id);
      if (isNew) break;
    }
  };
  if (navigator.locks) {
    await navigator.locks.request(workKey, {ifAvailable: true}, lock => lock && present());
  } else {
    await present();
  }
}

async function watchWork(current) {
  if (call !== current || current.workPolling) return;
  clearTimeout(current.workPoll);
  current.workPolling = true;
  try {
    const headers = {'X-AgentHop-Nora': workScope};
    const {reports} = await request(current, workReports, {headers});
    current.workReports = reports;
    void deliverWorkReport(current).catch(() => {});
  } catch {
    // Retry independently of capture and playback.
  } finally {
    current.workPolling = false;
    if (call === current) current.workPoll = setTimeout(() => void watchWork(current), workPollInterval);
  }
}

function announceHandoff(current, text, captureId, failed = false) {
  if (failed) {
    show(workMessage, text);
    workLink.hidden = true;
    delete workLink.dataset.thread;
    workResult.hidden = false;
  }
  if (current.captureId === captureId && !current.speech && !current.voiced) void respond(current, text, captureId);
}

function deliverReply(current) {
  const ready = current.readyReply;
  if (!ready || call !== current) return;
  if (current.latest !== ready.requestId || current.utteranceId !== ready.captureId) {
    current.readyReply = null;
    if (current.latest === ready.requestId) current.latest = null;
    return;
  }
  // Give an in-progress capture time to become a transcript before letting it supersede a reply.
  if (current.pending || current.voiced >= minVoiceFrames) return;
  current.readyReply = null;
  current.latest = null;
  let {answer} = ready;
  if (ready.drawing) {
    if (current.drawingRequest !== ready.drawing) return;
    current.drawingRequest = null;
    const result = {answer, capturedAt: ready.drawing.capturedAt};
    panel.dispatchEvent(new CustomEvent('nora:' + ready.drawing.surface + '-answer', {detail: result}));
    answer = result.answer;
  }
  if (ready.interrupted) {
    listen(current);
  } else {
    void respond(current, answer, ready.captureId);
  }
}

async function playReply(current, requestId, sentText, receipt, confirmation, captureId, drawing) {
  try {
    const answer = await waitForReply(current, requestId, sentText, receipt, captureId);
    const interrupted = confirmation && !await confirmation;
    if (!answer || call !== current || current.latest !== requestId) return;
    current.readyReply = {answer, requestId, captureId, interrupted, drawing};
    deliverReply(current);
  } catch (error) {
    if (call === current && current.latest === requestId) {
      current.latest = null;
      listen(current, error.message);
    }
  }
}

async function sendMessage(current, text, captureId, drawing) {
  const foreground = () => captureId === current.utteranceId;
  try {
    if (foreground()) showState('pending', 'Sending to Nora…');
    const requestId = crypto.randomUUID();
    const typed = isTyped(current, captureId);
    const sentText = current.thread ? text : (typed ? textOpening : opening) + text;
    const result = await postVoice(current, threads + (current.thread ? '/' + current.thread + '/send' : ''),
      sentText, requestId);
    if (call !== current) return;
    if (result.cancelled) {
      if (foreground()) listen(current);
      return;
    }
    if (result.id && result.id !== current.thread) {
      current.thread = result.id;
      rememberThread(current.thread);
    }
    if (!foreground()) {
      if (drawing) return;
      // Drain an older opening so its authorized work can continue silently.
      void waitForReply(current, requestId, sentText, result, captureId).catch(() => {});
      return;
    }
    current.latest = requestId;
    showTurnState(current, result.queued ? 'pending' : 'working', result.queued ? 'Queued…' : 'Working…');
    let confirmation;
    const correction = /^(?:nora[, ]+)?(?:correction\b|(?:no[, .]+)?i meant\b|make that\b)/i.test(text.trim());
    if (correction && (result.steered || result.queued) && captureId === current.captureId && !current.voiced && !current.speech) {
      const notice = result.steered ? 'I sent the correction to the active turn.' : 'The correction is queued.';
      if (typed) addMessage('Nora', notice);
      else confirmation = speak(current, notice);
    }
    void playReply(current, requestId, sentText, result, confirmation, captureId, drawing);
  } catch (error) {
    if (call !== current) return;
    if (error.status === 404 && current.thread) {
      current.latest = null;
      const saved = restoreThread();
      if (saved && saved !== current.thread) {
        current.thread = saved;
        showThread(saved);
        if (foreground()) listen(current, 'Saved conversation restored. ' + (isTyped(current, captureId) ? 'Send your message again to continue.' : 'Speak again to continue.'));
        return;
      }
      current.thread = undefined;
      rememberThread(undefined);
      if (foreground()) listen(current, 'Previous conversation unavailable. ' + (isTyped(current, captureId) ? 'Send your message again to start fresh.' : 'Speak again to start fresh.'));
      return;
    }
    if (foreground()) listen(current, error.message);
  }
}

function onFrame(current, frame) {
  if (call !== current || current.muted) return;
  const rms = Math.sqrt(frame.reduce((sum, sample) => sum + sample * sample, 0) / frame.length);
  const level = Math.min(1, Math.max(0, (rms - voiceThreshold) / (32768 * .12)));
  showLevel(Math.round(level * 12) / 12);
  current.frames.push(frame);
  if (rms > voiceThreshold) {
    current.voiced++;
    current.quiet = 0;
    if (current.voiced >= minVoiceFrames && current.speech) {
      stopSpeaking(current);
      listen(current);
    }
  } else if (current.voiced) {
    current.quiet++;
  } else if (current.frames.length > 10) {
    current.frames.shift();
  }
  if (current.quiet < pauseFrames && current.frames.length < current.maxFrames) return;
  captureSpeech(current);
}

function createConversation() {
  noraThread = restoreThread();
  restoreReports();
  const current = {abort: new AbortController(), thread: noraThread, outgoing: Promise.resolve(), captureId: 0, presenceId: 0,
    transcriptions: Promise.resolve(), pending: 0, launches: 0, voiced: 0};
  call = current;
  current.workPoll = setTimeout(() => void watchWork(current), workPollInterval);
  return current;
}

async function start() {
  const Audio = window.AudioContext || window.webkitAudioContext;
  if (!navigator.mediaDevices?.getUserMedia || !Audio) {
    status.textContent = 'This browser does not support voice calls.';
    return;
  }
  const current = call || createConversation();
  toggle.textContent = 'End call';
  toggle.setAttribute('data-active', '');
  mute.textContent = 'Mute mic';
  mute.hidden = false;
  mute.disabled = true;
  showThread(current.thread);
  show(drawingError, '');
  hideSessionVisual();
  showState('pending', 'Waiting for microphone…');
  let audio;
  const starting = () => call === current && current.audio === audio;
  try {
    audio = current.audio = new Audio();
    const frameBytes = 2 * Math.round(current.audio.sampleRate / 50);
    current.maxFrames = Math.min(1000, Math.floor((4 * 1024 * 1024 - 44) / frameBytes));
    await current.audio.resume();
    if (!starting()) return;
    const stream = await navigator.mediaDevices.getUserMedia({audio: {
      channelCount: 1, echoCancellation: true, noiseSuppression: true,
    }});
    if (!starting()) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    current.stream = stream;
    await current.audio.audioWorklet.addModule('/agenthop/call-mic.mjs');
    if (!starting()) return;
    current.mic = new AudioWorkletNode(current.audio, 'call-mic');
    current.micGeneration = 0;
    current.mic.port.onmessage = ({data: {frame, generation}}) => {
      if (starting() && generation === current.micGeneration) onFrame(current, frame);
    };
    current.audio.createMediaStreamSource(stream).connect(current.mic);
    current.mic.connect(current.audio.destination);
    stream.getAudioTracks()[0].addEventListener('ended', () => {
      if (starting()) endVoice(current, 'Microphone disconnected.');
    });
    resetSpeech(current);
    mute.disabled = false;
    showMic('live');
    listen(current, 'Hi, I’m here. Listening…');
    if (!current.latest && !current.pending && !current.launches && !current.speech) {
      void speak(current, 'Hi, I’m here.', {greeting: true});
    }
  } catch (error) {
    if (starting()) endVoice(current, error.name === 'NotAllowedError' ? 'Allow microphone access and start the call again.' : 'Could not open the microphone.');
  }
}

const primitives = ['rectangle', 'rounded rectangle', 'circle', 'ellipse', 'triangle', 'line', 'diamond', 'pentagon', 'hexagon', 'star', 'heart'];
const drawingColors = new Map([
  ['blue', '#3667bd'], ['green', '#2e8053'], ['red', '#c53f45'], ['orange', '#dc782c'],
  ['purple', '#8054af'], ['pink', '#d65790'], ['yellow', '#e7bf36'], ['black', '#20242a'],
  ['white', '#ffffff'], ['grey', '#65707a'], ['gray', '#65707a'],
]);
const svgNS = 'http://www.w3.org/2000/svg';

function svg(tag, attributes) {
  const node = document.createElementNS(svgNS, tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
  return node;
}

function shapeNode({type, x, y, w, h, color, angle = 0}) {
  const group = svg('g', {transform: `translate(${x} ${y}) rotate(${angle}) scale(${w / 100} ${h / 100})`, fill: color});
  const paths = {
    triangle: 'M0 -50 50 50 -50 50Z',
    diamond: 'M0 -50 50 0 0 50 -50 0Z',
    pentagon: 'M0 -50 50 -12 32 50 -32 50 -50 -12Z',
    hexagon: 'M-25 -50 25 -50 50 0 25 50 -25 50 -50 0Z',
    star: 'M0 -50 13 -15 50 -14 22 10 32 50 0 27 -32 50 -22 10 -50 -14 -13 -15Z',
    heart: 'M0 50 C-12 37 -50 11 -50 -18 C-50 -54 -14 -59 0 -29 C14 -59 50 -54 50 -18 C50 11 12 37 0 50Z',
  };
  if (type === 'ellipse' || type === 'circle') {
    group.append(svg('ellipse', {rx: 50, ry: type === 'circle' ? 50 * w / h : 50}));
  } else if (type === 'line') {
    group.setAttribute('transform', `translate(${x} ${y}) rotate(${angle})`);
    group.append(svg('line', {x1: -w / 2, x2: w / 2, stroke: color, 'stroke-width': h, 'stroke-linecap': 'round'}));
  } else if (paths[type]) {
    group.append(svg('path', {d: paths[type]}));
  } else {
    group.append(svg('rect', {x: -50, y: -50, width: 100, height: 100, rx: type === 'rounded rectangle' ? 20 : 0}));
  }
  return group;
}

function parseScene(data) {
  if (data?.version !== 1 || !Array.isArray(data.shapes) || data.shapes.length > 48) throw new Error('Invalid scene.');
  const limit = (value, min, max) => Number.isFinite(value) && value >= min && value <= max;
  const shapes = data.shapes.map(({type, x, y, w, h, color, angle = 0}) => {
    if (!primitives.includes(type) || typeof color !== 'string' || !/^#[0-9a-f]{6}$/i.test(color) ||
        !limit(x, 0, 480) || !limit(y, 0, 320) || !limit(w, 1, 480) ||
        !limit(h, 1, 320) || !limit(angle, -360, 360)) throw new Error('Invalid shape.');
    return {type, x, y, w, h, color, angle};
  });
  const {labels = [], caption = ''} = data;
  if (!Array.isArray(labels) || labels.length > 12 || typeof caption !== 'string' || caption.length > 160) {
    throw new Error('Invalid annotations.');
  }
  const annotations = labels.map(({text, x, y}) => {
    if (typeof text !== 'string' || !text.trim() || text.length > 48 ||
        !limit(x, 0, 480) || !limit(y, 0, 320)) throw new Error('Invalid label.');
    return {text: text.trim(), x, y};
  });
  return {version: 1, shapes, labels: annotations, caption: caption.trim()};
}

function mountDrawingResults(panel) {
  const canvas = document.getElementById('nora-canvas');
  const empty = {version: 1, shapes: [], labels: [], caption: ''};
  let scene = empty;

  function render(next) {
    scene = next;
    if (!scene.shapes.length) return;
    const labels = scene.labels.map(({text, x, y}) => {
      const label = svg('text', {x, y, 'text-anchor': 'middle', 'font-size': 18, fill: '#17292d'});
      label.textContent = text;
      return label;
    });
    canvas.replaceChildren(...scene.shapes.map(shapeNode), ...labels);
    canvas.setAttribute('aria-label', [scene.caption || 'Nora’s drawing', ...scene.labels.map(label => label.text)].join('. '));
    showVisual(drawingView);
  }

  function displayDrawing(data, capturedAt) {
    const next = parseScene(data);
    if (!next.shapes.length) throw new Error('Empty drawing.');
    render(next);
    performance.measure?.('nora-drawing-render', {start: capturedAt});
  }

  function clearDrawing() {
    scene = empty;
    canvas.replaceChildren();
    canvas.setAttribute('aria-label', 'Nora’s drawing');
    if (!drawingView.hidden) showVisual();
    show(drawingError, '');
  }

  clearDrawing();
  window.addEventListener('pageshow', event => {
    if (event.persisted) clearDrawing();
  });

  panel.addEventListener('nora:drawing-request', ({detail}) => {
    const command = detail.text.trim().replace(/^(?:(?:hey nora|nora|please|can you|could you|would you|no|actually|yes|now|i meant|i want you to|i would like you to)[,.\s]+)*/i, '');
    const visible = !drawingView.hidden;
    const simpleCommand = command.toLowerCase().replace(/\s+/g, ' ').replace(/[.!?]+$/, '')
      .replace(/,? please$/, '').replace(/ (?:right now|now)$/, '');
    const removal = simpleCommand.match(/^(?:clear|erase|remove|delete|hide|dismiss|scrape off|wipe off|take down|get rid of) (.+)$/) ||
      simpleCommand.match(/^(?:scrape|wipe|take) (.+) (?:off|down)(?: (?:the |this |your )?(?:canvas|screen|window))?$/);
    const target = removal?.[1].replace(/ (?:from|off) (?:the |this |your )?(?:canvas|screen|window)$/, '')
      .replace(/^(?:(?:the|that|this|your|current) )+/, '');
    const drawingTarget = /^(?:drawing|diagram|image|picture|sketch|illustration|canvas)$/;
    const namedTarget = target?.match(/^(.+) (?:drawing|diagram|image|picture|sketch|illustration)$/);
    const description = [scene.caption, ...scene.labels.map(label => label.text)].join(' ').toLowerCase();
    const namedDrawing = namedTarget && namedTarget[1].split(' ').every(word => description.includes(word));
    if (target && (drawingTarget.test(target) || namedDrawing ||
        (/^(?:it|this|that)$/.test(target) && (visible || (detail.pending && sessionView.hidden))))) {
      const start = performance.now();
      clearDrawing();
      detail.cleared = true;
      detail.localStatus = 'Drawing cleared.';
      performance.measure?.('nora-drawing-clear', {start});
      performance.measure?.('nora-drawing-clear-from-capture', {start: detail.capturedAt});
      return;
    }
    // Handle unambiguous single shapes and their color changes without a model turn.
    const simpleShape = simpleCommand.match(/^(?:(?:draw|sketch|make|create|show)(?: me)?|(?:replace|swap) (?:it|the (?:drawing|diagram|image|picture)) (?:with|for)) (?:a |an )?(\w+) (circle|square|rectangle|rounded rectangle|ellipse|triangle|diamond|pentagon|hexagon|star|heart)$/);
    const recolor = visible && scene.shapes.length === 1 && scene.labels.length === 0 &&
      simpleCommand.match(/^(?:make|(?:re)?color|(?:re)?colour|paint) (?:it|the shape) (\w+)$/);
    const colorName = simpleShape?.[1] || recolor?.[1];
    const color = drawingColors.get(colorName);
    if (color) {
      const shape = simpleShape?.[2];
      const next = shape ? {version: 1, caption: `${colorName} ${shape}`, shapes: [{
        type: shape === 'square' ? 'rectangle' : shape, x: 240, y: 160, w: 140,
        h: /rectangle|ellipse/.test(shape) ? 92 : 140, color,
      }]} : {...scene, shapes: [{...scene.shapes[0], color}]};
      if (recolor && !simpleShape) {
        const type = scene.shapes[0].type;
        const name = type === 'rectangle' && scene.shapes[0].w === scene.shapes[0].h ? 'square' : type;
        const previousColor = scene.caption.split(' ')[0];
        if (drawingColors.has(previousColor) && scene.caption === previousColor + ' ' + name) {
          next.caption = `${colorName} ${name}`;
        }
      }
      displayDrawing(next, detail.capturedAt);
      detail.localStatus = 'Drawing ready.';
      return;
    }
    const isCanvasLocation = /\b(?:in|inside|on) (?:the |your |this |nora(?:’|')s )?(?:nora )?(?:window|canvas)\b/i;
    const windowRequest = command.split(/[,.!;]|\b(?:but|instead)\b|(?=\bi (?:want|would like)\b)/i).some(clause =>
      isCanvasLocation.test(clause) &&
      /^(?:(?:i (?:want|would like) (?:you to )?|can you |could you |please ))?(?:draw|sketch|illustrate|visualize|show|put|render)\b|^i (?:want|would like) (?:it|that|this|them|(?:the |a )?(?:drawing|diagram|visual|sketch))\b/i.test(clause.trim()));
    const request = /^(?:draw|sketch|illustrate|diagram|visualize)\b/i.test(command) ||
      /^(?:(?:make|create|show)(?: me)?|i (?:want|would like)) (?:a |the )?(?:drawing|diagram|illustration|sketch)\b/i.test(command) ||
      /\bas a (?:drawing|diagram|sketch)\b|^show(?: me)? (?:it|that|them|this)\b.*\bhere\b/i.test(command);
    const replace = /^(?:replace|swap) (?:(?:the |this |that |current )?(?:drawing|diagram|image|picture|sketch)|it|that|this) (?:with|for)\b/i.test(command);
    const edit = (visible || (detail.pending && sessionView.hidden)) && (
      /^(?:edit|update|change|revise|redraw|make|recolor|resize) (?:it|that|this|(?:the |current )?(?:drawing|diagram|image|picture|sketch))\b/i.test(command) ||
      /^(?:add|remove|delete|rename|move|color|recolor|label|make|change|resize|put) (?:\S+ ){0,3}(?:labels?|arrows?|box(?:es)?|circles?|rectangles?|titles?|nodes?|shapes?|colou?rs?)\b/i.test(command)
    );
    if (!request && !windowRequest && !replace && !edit) return;
    detail.prompt = [
      'Draw directly in the active Nora voice window. Use the discussion to resolve references such as “that” and turn any earlier Mermaid or text explanation of the subject into the actual visual.',
      'Return one JSON object with version: 1, shapes (1–48, ordered back to front), optional labels (up to 12) and a brief plain-text caption (up to 160 characters).',
      `Each shape has type (one of ${primitives.join(', ')}), center x (0–480) and y (0–320), w (1–480), h (1–320), six-digit hex color, and optional angle (-360–360 degrees).`,
      'The canvas is cream, 480 by 320. Use equal width and height for circles and h for line thickness. Labels have text (up to 48 characters), centered x (0–480) and baseline y (0–320). Labels use an 18-unit font. Prefer short labels. Estimate 10 units per character and leave at least 8 units of padding on each side inside any labeled shape. Use light fills behind labels.',
      'The window renders this JSON itself. Answer directly with the object as your final response. Skip commentary and tools. Reuse the existing drawing for requested edits. If the discussion leaves the subject unclear, return {"version":1,"question":"A brief clarification question?"}.',
      `Request: ${detail.text}`,
      `Existing drawing: ${JSON.stringify(scene)}`,
    ].join('\n');
  });
  panel.addEventListener('nora:drawing-answer', ({detail}) => {
    try {
      const raw = detail.answer.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
      if (raw.length > 20_000) throw new Error('Drawing is too large.');
      const data = JSON.parse(raw);
      if (data?.version === 1 && data.shapes === undefined && typeof data.question === 'string' &&
          data.question.trim().endsWith('?') && data.question.length <= 160) {
        detail.answer = data.question.trim();
        return;
      }
      displayDrawing(data, detail.capturedAt);
      detail.answer = 'I drew it in this window.';
    } catch {
      detail.answer = 'I couldn’t draw that. Ask me to draw it again.';
      show(drawingError, 'Drawing unavailable. Ask Nora to draw it again.');
    }
  });
}

function pollVisibleSidebar(load) {
  setInterval(() => void load(), 10_000);
  window.addEventListener('focus', () => void load());
  document.addEventListener('visibilitychange', () => void load());
  void load();
}

function mountOpenSessions() {
  const list = document.getElementById('nora-open-sessions-list');
  const message = document.getElementById('nora-open-sessions-status');
  let loading = false;
  let signature;

  async function load() {
    if (loading || !list.isConnected || document.hidden) return;
    loading = true;
    try {
      // This is the same roster and live flag used by agenthop_list_sessions(open_only).
      const {threads: roster} = await request(null, threads);
      const open = roster.filter(session => session.live && !session.archived && !session.archived_in_agenthop);
      const next = JSON.stringify(open.map(({id, title}) => [id, title]));
      if (next !== signature) {
        const focused = list.contains(document.activeElement) ? document.activeElement.getAttribute('href') : null;
        list.replaceChildren(...open.map(session => {
          const row = document.createElement('li');
          const link = document.createElement('a');
          link.textContent = session.title || 'Untitled conversation';
          link.href = `/agenthop/?session=${encodeURIComponent(session.id)}`;
          link.target = 'AgentHopMasterview';
          row.append(link);
          return row;
        }));
        signature = next;
        if (focused) [...list.querySelectorAll('a')].find(link => link.getAttribute('href') === focused)?.focus({preventScroll: true});
      }
      list.hidden = !open.length;
      message.textContent = open.length ? '' : 'No open sessions.';
    } catch {
      message.textContent = list.hidden ? 'Open sessions unavailable. Retrying automatically.' :
        'Showing previous sessions. Retrying automatically.';
    } finally {
      loading = false;
    }
  }

  pollVisibleSidebar(load);
}

function mountAccountUsage() {
  const disclosure = document.getElementById('nora-usage');
  const list = document.getElementById('nora-usage-accounts');
  const message = document.getElementById('nora-usage-status');
  const endpoint = '/agenthop/api/session-accounts';
  const resetFormat = new Intl.DateTimeFormat(undefined, {dateStyle: 'medium', timeStyle: 'short'});
  const windows = [
    ['5-hour', 'five_hour_used', 'five_hour_reset'],
    ['Weekly', 'weekly_used', 'weekly_reset'],
  ];
  let accounts;
  let loading = false;
  let resetTimer;

  function node(tag, value, className) {
    const element = document.createElement(tag);
    if (value) element.textContent = value;
    if (className) element.className = className;
    return element;
  }

  function render() {
    clearTimeout(resetTimer);
    const now = Date.now();
    let nextReset = Infinity;
    list.replaceChildren(...accounts.map(account => {
      const row = node('li');
      row.append(node('strong', account.id));
      if (account.active) row.append(node('span', 'Selected', 'nora-usage-selected'));
      const unavailable = account.duplicate ? 'Duplicate account' :
        !account.authenticated ? 'Sign-in required' :
          account.status === 'error' && !account.usage_stale ? 'Usage check failed' : '';
      if (unavailable) {
        row.append(node('p', unavailable, 'nora-usage-note'));
        return row;
      }
      if (account.usage_stale) row.append(node('p', 'Previous usage · check unavailable', 'nora-usage-note'));
      const limits = node('dl', '', 'nora-usage-limits');
      for (const [label, usedKey, resetKey] of windows) {
        const used = account[usedKey];
        const reset = new Date(account[resetKey] * 1000);
        const knownReset = account[resetKey] > 0 && Number.isFinite(reset.getTime());
        const expired = knownReset && reset.getTime() <= now;
        if (knownReset && !expired) nextReset = Math.min(nextReset, reset.getTime());
        const knownUsage = Number.isFinite(used) && used >= 0 && used <= 100;
        const limit = node('div');
        const value = node('dd', expired ? 'Stale' : knownUsage ? `${100 - used}% left` : 'Usage unknown');
        const resetLabel = knownReset ? `${expired ? 'Reset was due' : 'Resets'} ${resetFormat.format(reset)}` : 'Reset time unknown';
        value.append(node('small', resetLabel));
        limit.append(node('dt', label), value);
        limits.append(limit);
      }
      row.append(limits);
      return row;
    }));
    if (disclosure.open && !document.hidden && Number.isFinite(nextReset)) {
      resetTimer = setTimeout(render, Math.min(nextReset - now, 2_147_483_647));
    }
  }

  async function load() {
    if (loading || !disclosure.isConnected || document.hidden) return;
    loading = true;
    try {
      // The GET endpoint refreshes upstream usage only when its shared cache expires.
      const {accounts: latest} = await request(null, endpoint);
      accounts = latest.map(account => {
        if (!account.authenticated || account.duplicate || !['error', 'unknown'].includes(account.status)) return account;
        const previous = accounts?.find(row => row.id === account.id && row.authenticated && !row.duplicate);
        if (!previous || !windows.some(([, usedKey]) => Number.isFinite(previous[usedKey]))) return account;
        const retained = {...account, usage_stale: true};
        for (const [, usedKey, resetKey] of windows) {
          retained[usedKey] = previous[usedKey];
          retained[resetKey] = previous[resetKey];
        }
        return retained;
      }).sort((a, b) => Number(b.active) - Number(a.active));
      render();
      message.textContent = accounts.length ? 'Last reported usage. Reset times are local.' : 'No Codex accounts configured.';
    } catch {
      if (accounts) render();
      message.textContent = accounts ? 'Showing previous usage. Retrying automatically.' : 'Account usage unavailable. Retrying automatically.';
    } finally {
      loading = false;
    }
  }

  disclosure.addEventListener('toggle', () => {
    if (!disclosure.open) clearTimeout(resetTimer);
    else if (accounts) render();
  });
  window.addEventListener('storage', event => {
    if (event.key === 'agenthop.account.changed') void load();
  });
  pollVisibleSidebar(load);
}

if (new URLSearchParams(location.search).get('view') === 'nora') {
  mountDrawingResults(panel);
  document.querySelector('.agenthop-home').remove();
  document.title = 'Nora · AgentHop';
  panel.hidden = false;
  mountAccountUsage();
  mountOpenSessions();
  const syncPuppetVisibility = () => panel.toggleAttribute('data-puppet-paused', document.hidden);
  syncPuppetVisibility();
  document.addEventListener('visibilitychange', syncPuppetVisibility);
  document.addEventListener('visibilitychange', () => {
    if (call && !document.hidden) void watchWork(call);
  });
  if ('IntersectionObserver' in window) {
    const avatar = panel.querySelector('.call-avatar');
    new IntersectionObserver(([entry]) => {
      avatar.toggleAttribute('data-offscreen', !entry.isIntersecting);
    }).observe(avatar);
  }
  showThread(noraThread);
  restoreReports();
  restoreWorkHistory();
  composer.addEventListener('submit', event => {
    event.preventDefault();
    const text = messageInput.value.trim();
    if (!text) return;
    const current = call || createConversation();
    stopSpeaking(current);
    resetSpeech(current);
    if (current.sessionLookup) hideSessionVisual();
    const captureId = ++current.captureId;
    current.textCapture = captureId;
    addMessage('You', text);
    messageInput.value = '';
    const drawingCleared = submitMessage(current, text, captureId, performance.now());
    if (!drawingCleared) messageInput.focus();
  });
  toggle.addEventListener('click', () => {
    if (call?.audio) endVoice(call);
    else void start();
  });
  mute.addEventListener('click', () => {
    const current = call;
    current.muted = !current.muted;
    current.stream.getAudioTracks().forEach(track => { track.enabled = !current.muted; });
    // Drop queued frames from the previous capture period, even after a quick unmute.
    current.mic.port.postMessage({muted: current.muted, generation: ++current.micGeneration});
    mute.textContent = current.muted ? 'Unmute mic' : 'Mute mic';
    showMic(current.muted ? 'muted' : 'live');
    if (current.muted) captureSpeech(current);
    deliverReply(current);
    if (!current.latest && !current.pending && !current.speech && !current.launches) listen(current);
  });
  interrupt.addEventListener('click', () => {
    if (!call?.speech) return;
    stopSpeaking(call);
    listen(call);
  });
  window.addEventListener('pagehide', () => finish());
} else {
  window.name = 'AgentHopMasterview';
  const launcher = document.getElementById('open-nora');
  let noraWindow;
  launcher.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (!noraWindow || noraWindow.closed) {
      const width = Math.min(1200, window.screen.availWidth || 1200);
      const height = Math.min(860, window.screen.availHeight || 860);
      noraWindow = window.open(launcher.href, launcher.target, `popup,width=${width},height=${height}`);
    }
    if (!noraWindow) return;
    event.preventDefault();
    noraWindow.focus();
  });
}
