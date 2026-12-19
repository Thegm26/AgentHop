const toggle = document.getElementById('call-toggle');
const panel = document.getElementById('call-panel');
const status = document.getElementById('call-status');
const micStatus = document.getElementById('call-mic-status');
const mute = document.getElementById('call-mute');
const interrupt = document.getElementById('call-interrupt');
const chat = document.getElementById('call-chat');
const you = document.getElementById('call-you');
const reply = document.getElementById('call-reply');
const progress = document.getElementById('call-progress');
const handoffs = document.getElementById('call-handoffs');
const sessionView = document.getElementById('call-sessions');
const sessionMessage = document.getElementById('call-sessions-message');
const sessionCounts = document.getElementById('call-session-counts');
const sessionStatuses = {running: 'Running', waiting: 'Waiting', open: 'Open', error: 'Error', unlinked: 'Unlinked'};
const threads = '/agenthop/chat/api/threads';
const workReports = '/agenthop/chat/api/nora-work';
const opening = 'We are on a voice call in AgentHop Masterview. Your name is Nora. Coordinate Codex sessions from Masterview. When I give you a clear new, independent work request, start a separate Codex session with the task and return to the call as soon as the handoff is confirmed. Treat discussion and follow-ups as part of this call. Send to or stop an existing session only when I ask. Reply in short, natural, plain speech. Ask a short question if my intent or target is unclear. My first utterance follows.\n\n';
const threadKey = 'agenthop.nora.thread';
const workKey = 'agenthop.nora.work';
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
  panel.dataset.callState = state;
  if (status.textContent !== message) status.textContent = message;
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
  if (current.sessionLookup) sessionView.hidden = true;
  stopSpeaking(current);
  current.mic?.disconnect();
  current.stream?.getTracks().forEach(track => track.stop());
  current.audio?.close().catch(() => {});
  toggle.textContent = 'Start call';
  toggle.removeAttribute('data-active');
  mute.disabled = true;
  mute.hidden = true;
  showMic('off');
  show(progress, '');
  showState('idle', message);
}

function listen(current, message = 'Listening…') {
  if (call !== current) return;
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

function request(current, path, options = {}) {
  const transcription = path.endsWith('/transcribe');
  const message = options.method === 'POST' && !transcription
    ? 'Delivery timed out. Check AgentHop before repeating the request.'
    : 'AgentHop did not respond in time.';
  return bounded(current.abort.signal, transcription ? 35_000 : 12_000, message, async signal => {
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
  prepared.audio = bounded(speech.abort.signal, 12_000, 'Speech generation timed out.', async signal => {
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

async function playSpeech(current, speech, buffer) {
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
      signal.addEventListener('abort', stop, {once: true});
      audio.addEventListener('statechange', checkAudio);
      showState('speaking', 'Speaking…');
    } catch {
      done(new Error('The browser couldn’t play Nora’s audio.'));
    }
  });
}

async function speak(current, text, {workUpdate = false} = {}) {
  stopSpeaking(current);
  const speech = {abort: new AbortController()};
  current.speech = speech;
  if (!workUpdate) show(reply, 'Nora: ' + text);
  interrupt.hidden = false;
  const chunks = workUpdate ? [text] : speechChunks(text);
  let message = 'Listening…';
  try {
    let prepared = prepareSpeech(current, speech, chunks[0]);
    for (let index = 0; index < chunks.length; index++) {
      if (!prepared.ready) showState('thinking', index ? 'Preparing the next part…' : 'Preparing spoken reply…');
      const audio = await prepared.audio;
      if (current.speech !== speech) return;
      const playing = playSpeech(current, speech, audio);
      if (index + 1 < chunks.length) prepared = prepareSpeech(current, speech, chunks[index + 1]);
      await playing;
      if (current.speech !== speech) return;
      if (!workUpdate && index + 1 < chunks.length) {
        await deliverWorkReport(current, speech);
        if (current.speech !== speech) return;
      }
    }
  } catch (error) {
    message = (error.message || 'Voice playback unavailable.') +
      (workUpdate ? ' Update shown below.' : ' Reply shown below.');
  }
  if (current.speech !== speech) return;
  stopSpeaking(current);
  if (current.latest && message === 'Listening…') showState('thinking', 'Working…');
  else listen(current, message);
  if (!workUpdate) void deliverWorkReport(current).catch(() => {});
}

async function waitForReply(current, requestId, sentText) {
  const expires = Date.now() + 30_000;
  const watching = () => call === current && current.latest === requestId;
  let failures = 0;
  while (watching() && Date.now() < expires) {
    let page;
    try {
      page = await request(current, threads + '/' + current.thread);
      if (!watching()) return;
      failures = 0;
    } catch (error) {
      if (!watching()) return;
      if (!(error instanceof TypeError || error.status === 408 || error.status === 429 || error.status >= 500) || ++failures > 3) throw error;
      if (!current.pending) showState('thinking', 'Reconnecting to the call…');
      await new Promise(resolve => setTimeout(resolve, 750 * failures));
      continue;
    }
    if (page.turn_error) throw new Error(page.turn_error);
    if (page.state === 'systemError' || page.read_only) throw new Error('The call chat is unavailable.');
    if (!current.pending && !current.speech) {
      if (page.flags.includes('waitingOnApproval') || page.flags.includes('waitingOnUserInput')) {
        showState('idle', 'Nora needs input in the call chat.');
      } else {
        showState('thinking', 'Working…');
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
      if (!current.pending) {
        const activity = items.findLast(item => item.status === 'inProgress');
        const detail = {commandExecution: 'Running a command…', fileChange: 'Editing files…'}[activity?.kind];
        show(progress, [last?.text, detail].filter(Boolean).join('\n'));
      }
    }
    await new Promise(resolve => setTimeout(resolve, 850));
  }
  if (watching()) throw new Error('Nora has not answered yet. You can keep talking or check the call chat.');
}

function captureSpeech(current) {
  const end = current.frames.length - Math.max(0, current.quiet - trailingFrames);
  const body = wav(current.frames.slice(0, end), current.audio.sampleRate);
  const captureId = ++current.captureId;
  if (current.sessionLookup) sessionView.hidden = true;
  resetSpeech(current);
  current.pending++;
  current.transcriptions = current.transcriptions.then(async () => {
    try {
      if (call !== current) return;
      showState('thinking', 'Transcribing…');
      const {text} = await request(current, '/agenthop/chat/api/transcribe', {method: 'POST', body});
      if (call !== current) return;
      if (!text) {
        if (!current.latest) listen(current);
        return;
      }
      current.utteranceId = captureId;
      deliverReply(current);
      show(you, 'You: ' + text);
      if (/^nora[.!?\s]*$/i.test(text.trim())) {
        void speak(current, 'I’m here. Go ahead.');
        return;
      }
      const sessionQuery = sessionStatusRequest(text);
      if (sessionQuery) {
        void showSessionOverview(current, captureId, sessionQuery);
        return;
      }
      const task = separateTask(text);
      if (task) {
        if (current.latest) showState('thinking', 'Working…');
        else listen(current);
        void startSeparateWork(current, task, captureId);
        return;
      }
      current.pending++;
      current.outgoing = current.outgoing.then(async () => {
        try {
          if (call === current) await sendSpeech(current, text, captureId);
        } finally {
          current.pending--;
          deliverReply(current);
        }
      });
    } catch (error) {
      if (call === current) listen(current, error.message + ' Speak again to retry.');
    } finally {
      current.pending--;
      deliverReply(current);
    }
  });
}

function sessionStatusRequest(text) {
  const command = text.toLowerCase().trim().replace(/^(?:(?:hey nora|nora|please)[,\s]+)+/, '')
    .replace(/[.!?]+$/, '').replace(/,? please$/, '').replace(/(?: in master\s?view| right now)+$/, '')
    .replace(/^(?:(?:can|could) you )?(?:show|tell) me /, '');
  const count = command.match(/^how many (?:work )?(?:(running|waiting|open|active) )?(?:codex )?sessions?(?: (?:do (?:i|we) have|are(?: there| we)?))?(?: (running|waiting|open|active))?$/);
  if (count) return count[1] || count[2] || 'all';
  const subject = command.replace(/^(?:show |give me |what(?:'s| is) (?:the )?status of )/, '')
    .replace(/^(?:a view of )?(?:my |our |the )?/, '');
  if (/^(?:work |codex )?session (?:count|status|overview)$/.test(subject) ||
      /^(?:active |work |codex )?sessions$/.test(subject)) return 'all';
  return null;
}

function renderSessionOverview(message, counts) {
  sessionCounts.replaceChildren();
  for (const [state, label] of Object.entries(sessionStatuses)) {
    if (!counts || (state === 'unlinked' && !counts[state])) continue;
    const row = document.createElement('div');
    const name = document.createElement('dt');
    const value = document.createElement('dd');
    row.dataset.state = state;
    name.textContent = label;
    value.textContent = counts[state];
    row.append(name, value);
    sessionCounts.append(row);
  }
  sessionCounts.hidden = !counts;
  sessionView.hidden = false;
  sessionMessage.textContent = message;
}

async function showSessionOverview(current, captureId, query) {
  current.sessionLookup = captureId;
  current.pending++;
  showState('thinking', 'Checking work sessions…');
  renderSessionOverview('Checking Masterview…');
  const latest = () => call === current && current.captureId === captureId;
  let spoken;
  try {
    // Let an in-flight call creation publish its private thread ID before counting.
    await current.outgoing;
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
    const active = new Set();
    for (const row of rows) {
      if (privateThreads.has(row.id) || row.archived || row.archived_in_agenthop || row.parent || row.is_agent ||
          row.empty_failed_chat || dismissed.includes(row.id) || !Object.hasOwn(counts, row.state)) continue;
      active.add(row.id);
      counts[row.state]++;
    }
    for (const {last_requested_thread: hint} of terminals) {
      if (!hint || (!privateThreads.has(hint) && !active.has(hint))) counts.unlinked++;
    }
    const total = Object.values(counts).reduce((sum, count) => sum + count, 0);
    renderSessionOverview(total ? `${total} in Masterview` : 'No work sessions in Masterview.', total ? counts : null);
    spoken = !total ? 'There are no work sessions in Masterview.'
      : Object.hasOwn(counts, query) ? `${counts[query]} ${counts[query] === 1 ? 'session is' : 'sessions are'} ${query}.`
      : `${total} work ${total === 1 ? 'session' : 'sessions'}. ${counts.running} running, ${counts.waiting} waiting.`;
  } catch {
    if (!latest()) return;
    spoken = 'I couldn’t read the work sessions in Masterview.';
    renderSessionOverview('Masterview unavailable. Ask again to retry.');
  } finally {
    if (current.sessionLookup === captureId) current.sessionLookup = null;
    current.pending--;
  }
  if (!current.voiced && !current.speech) void speak(current, spoken);
  else show(reply, 'Nora: ' + spoken);
}

function separateTask(text) {
  const command = text.trim().replace(/^(?:(?:nora|by the way|please)[,\s]+)*/i, '');
  const start = /^(?:open|start|create|launch|spawn)\s+(?:up\s+)?(?:a\s+)?(?:new|another|separate)\s+(?:codex\s+)?(?:session|chat|task|one)\b\s*(?:to\s+|and\s+|for\s+|[,:]\s*)/i;
  const inSeparate = /^in\s+(?:a\s+)?(?:new|another|separate)\s+(?:codex\s+)?(?:session|chat)\b[,:]?\s+/i;
  const prefix = command.match(start) || command.match(inSeparate);
  return prefix ? command.slice(prefix[0].length).trim() : '';
}

function postVoice(current, path, text, requestId, worker = false) {
  return request(current, path, {
    method: 'POST', headers: {'Content-Type': 'application/json', 'X-AgentHop-Nora': workScope},
    body: JSON.stringify({text, requestId, voice: true, ...(worker ? {worker} : {})}),
  });
}

async function startSeparateWork(current, task, captureId) {
  current.launches++;
  const item = document.createElement('li');
  item.textContent = 'Starting a separate session…';
  handoffs.hidden = false;
  handoffs.prepend(item);
  try {
    const result = await postVoice(current, threads, task,
      crypto.randomUUID(), true);
    if (call !== current) return;
    if (!result.id) {
      item.textContent = result.cancelled ? 'Session start cancelled.' : 'Session start could not be confirmed.';
      announceHandoff(current, item.textContent, captureId);
      return;
    }
    const link = document.createElement('a');
    link.href = '/agenthop/?session=' + encodeURIComponent(result.id);
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = task;
    item.replaceChildren(result.turn ? 'Started · ' : 'Submitted · ', link);
    announceHandoff(current, result.turn ? 'I started a separate Codex session.' : 'I submitted the task to a separate Codex session.', captureId);
  } catch (error) {
    if (call !== current) return;
    item.textContent = 'Session start could not be confirmed. ' + error.message;
    announceHandoff(current, 'I couldn’t confirm the session started. Check AgentHop before repeating the request.', captureId);
  } finally {
    current.launches--;
  }
}

function canPresentReport(current, speech) {
  return call === current && current.mic && !current.pending && !current.voiced &&
    !current.latest && !current.launches && !current.sessionLookup && (current.speech || undefined) === speech;
}

function writeWorkReport({id, thread, text, label}) {
  if (handoffs.querySelector(`[data-work-report="${id}"]`)) return;
  const item = document.createElement('li');
  item.dataset.workReport = id;
  const link = document.createElement('a');
  link.href = '/agenthop/?session=' + encodeURIComponent(thread);
  link.target = '_blank';
  link.rel = 'noopener';
  link.textContent = label;
  item.append(link, ' · ' + text);
  handoffs.prepend(item);
  handoffs.hidden = false;
}

async function deliverWorkReport(current, speech) {
  if (!current.workReports?.length || !canPresentReport(current, speech)) return;
  const present = async () => {
    if (!canPresentReport(current, speech)) return;
    restoreReports();
    const headers = {'Content-Type': 'application/json', 'X-AgentHop-Nora': workScope};
    for (const report of current.workReports) {
      const {id, label, status, text} = report;
      const isNew = id > lastReport;
      if (isNew) {
        writeWorkReport(report);
        const spoken = status === 'completed' ? 'Codex update. ' + text : `${label}. ${text}`;
        if (speech) {
          try {
            const audio = await prepareSpeech(current, speech, spoken).audio;
            if (current.speech === speech) await playSpeech(current, speech, audio);
          } catch {
            // The linked result is already visible if playback fails.
          }
        } else {
          await speak(current, spoken, {workUpdate: true});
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

function announceHandoff(current, text, captureId) {
  if (current.captureId !== captureId) return;
  if (current.speech || current.pending || current.voiced) show(reply, 'Nora: ' + text);
  else void speak(current, text);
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
  void speak(current, ready.answer);
}

async function playReply(current, requestId, sentText, captureId) {
  try {
    const answer = await waitForReply(current, requestId, sentText);
    if (!answer || call !== current || current.latest !== requestId) return;
    show(progress, '');
    current.readyReply = {answer, requestId, captureId};
    deliverReply(current);
  } catch (error) {
    if (call === current && current.latest === requestId) {
      current.latest = null;
      show(progress, '');
      listen(current, error.message);
    }
  }
}

async function sendSpeech(current, text, captureId) {
  try {
    showState('thinking', 'Sending to Nora…');
    const requestId = crypto.randomUUID();
    const sentText = current.thread ? text : opening + text;
    const result = await postVoice(current, threads + (current.thread ? '/' + current.thread + '/send' : ''),
      sentText, requestId);
    if (call !== current) return;
    if (result.cancelled) {
      listen(current);
      return;
    }
    if (!current.thread) {
      current.thread = result.id;
      rememberThread(current.thread);
    }
    current.latest = requestId;
    show(progress, '');
    showState('thinking', 'Working…');
    void playReply(current, requestId, sentText, captureId);
  } catch (error) {
    if (call !== current) return;
    if (error.status === 404 && current.thread) {
      current.latest = null;
      const saved = restoreThread();
      if (saved && saved !== current.thread) {
        current.thread = saved;
        showThread(saved);
        listen(current, 'Saved conversation restored. Speak again to continue.');
        return;
      }
      current.thread = undefined;
      rememberThread(undefined);
      listen(current, 'Previous conversation unavailable. Speak again to start fresh.');
      return;
    }
    listen(current, error.message);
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
  if (current.voiced >= minVoiceFrames) captureSpeech(current);
  else resetSpeech(current);
}

async function start() {
  const Audio = window.AudioContext || window.webkitAudioContext;
  if (!navigator.mediaDevices?.getUserMedia || !Audio) {
    status.textContent = 'This browser does not support voice calls.';
    return;
  }
  noraThread = restoreThread();
  restoreReports();
  const current = {abort: new AbortController(), thread: noraThread, outgoing: Promise.resolve(), captureId: 0,
    transcriptions: Promise.resolve(), pending: 0, launches: 0, voiced: 0};
  call = current;
  current.workPoll = setTimeout(() => void watchWork(current), workPollInterval);
  toggle.textContent = 'End call';
  toggle.setAttribute('data-active', '');
  mute.textContent = 'Mute mic';
  mute.hidden = false;
  mute.disabled = true;
  showThread(current.thread);
  show(you, '');
  show(reply, '');
  show(progress, '');
  sessionView.hidden = true;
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
    resetSpeech(current);
    mute.disabled = false;
    showMic('live');
    listen(current, current.thread ? 'Resumed. Listening…' : 'Listening…');
  } catch (error) {
    if (call === current) finish(error.name === 'NotAllowedError' ? 'Allow microphone access and start the call again.' : 'Could not open the microphone.');
  }
}

if (new URLSearchParams(location.search).get('view') === 'nora') {
  document.querySelector('.agenthop-home').remove();
  document.title = 'Nora · AgentHop';
  panel.hidden = false;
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
  toggle.addEventListener('click', () => {
    if (call) finish();
    else void start();
  });
  mute.addEventListener('click', () => {
    call.muted = !call.muted;
    call.stream.getAudioTracks().forEach(track => { track.enabled = !call.muted; });
    mute.textContent = call.muted ? 'Unmute mic' : 'Mute mic';
    resetSpeech(call);
    showMic(call.muted ? 'muted' : 'live');
    deliverReply(call);
    if (!call.latest && !call.pending && !call.speech) listen(call);
  });
  interrupt.addEventListener('click', () => {
    if (!call?.speech) return;
    stopSpeaking(call);
    listen(call);
  });
  window.addEventListener('pagehide', () => finish());
} else {
  const launcher = document.getElementById('open-nora');
  let noraWindow;
  launcher.addEventListener('click', event => {
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    if (!noraWindow || noraWindow.closed) {
      noraWindow = window.open(launcher.href, launcher.target, 'popup,width=500,height=680');
    }
    if (!noraWindow) return;
    event.preventDefault();
    noraWindow.focus();
  });
}
