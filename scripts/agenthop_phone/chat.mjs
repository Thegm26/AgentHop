const $ = id => document.getElementById(id);
const api = '/agenthop/chat/api/threads';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const view = new URLSearchParams(location.search).get('view');
const embedded = view === 'embedded';
const sessionView = view === 'session' || embedded;
const drafts = new Map();
const labels = {userMessage: 'You', agentMessage: 'Codex', plan: 'Plan', commandExecution: 'Command', fileChange: 'Files', queued: 'Queued'};
let threads = [];
let selected = '';
let revision = 0;
let archiveVersion = 0;
let detail;
let earlier = [];
let cursor;
let loading = false;
let posting = false;
let stopping = false;
let startingTurn;
const refiningLabel = 'Refining prompt…';
let accessDenied = false;
let rosterSignature = '';
let loadingRoster = false;
let rosterVersion = 0;
const archiving = new Set();
const deleting = new Set();
let messageSignature = '';
let pendingDraft;
let lastAutoCommand;
let dictation;
const canDictate = Boolean(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);

function voiceStatus(message = '') {
  const status = $('voice-status');
  status.textContent = message;
  status.classList.toggle('visually-hidden', !message);
}

function releaseMic(recording) {
  clearTimeout(recording.timer);
  recording.stream?.getTracks().forEach(track => track.stop());
}

function clearDictation() {
  if (!dictation) return;
  const recording = dictation;
  dictation = undefined;
  recording.upload.abort();
  if (recording.recorder?.state === 'recording') recording.recorder.stop();
  releaseMic(recording);
}

async function addTranscript(recording) {
  releaseMic(recording);
  if (dictation !== recording) return;
  recording.phase = 'transcribing';
  voiceStatus('Transcribing…');
  buttons();
  try {
    const blob = new Blob(recording.chunks, {type: recording.recorder.mimeType});
    if (!blob.size) throw new Error('No audio was recorded. Try again.');
    const response = await fetch('/agenthop/chat/api/transcribe', {
      method: 'POST', body: blob, signal: recording.upload.signal,
      credentials: 'omit', cache: 'no-store',
    });
    const result = await response.json();
    if (dictation !== recording) return;
    if (!response.ok) throw new Error(result.detail || 'Transcription failed. Try again.');
    if (!result.text) throw new Error('No speech detected. Try again.');
    const prompt = $('prompt');
    const separator = prompt.value && !/\s$/.test(prompt.value) ? ' ' : '';
    const available = prompt.maxLength - prompt.value.length - separator.length;
    if (available < result.text.length) throw new Error('Transcript is too long for this draft. Make room and try again.');
    prompt.value += separator + result.text;
    voiceStatus('Transcript added.');
  } catch (error) {
    if (dictation === recording) voiceStatus(error instanceof TypeError ? 'Could not reach AgentHop. Try again.' : error.message);
  } finally {
    if (dictation === recording) {
      clearDictation();
      buttons();
    }
  }
}

async function toggleDictation() {
  if (dictation?.phase === 'recording') {
    dictation.recorder.stop();
    releaseMic(dictation);
    dictation.phase = 'finishing';
    buttons();
    return;
  }
  if ($('dictate').disabled) return;
  const recording = {phase: 'opening', chunks: [], upload: new AbortController()};
  dictation = recording;
  voiceStatus('Waiting for microphone…');
  buttons();
  try {
    recording.stream = await navigator.mediaDevices.getUserMedia({audio: true});
    if (dictation !== recording) {
      releaseMic(recording);
      return;
    }
    const mimeType = ['audio/webm', 'audio/mp4', 'audio/ogg'].find(type => MediaRecorder.isTypeSupported(type));
    const recorder = new MediaRecorder(recording.stream, {mimeType, audioBitsPerSecond: 32000});
    recording.recorder = recorder;
    recorder.addEventListener('dataavailable', event => recording.chunks.push(event.data));
    recorder.addEventListener('stop', () => addTranscript(recording));
    recorder.addEventListener('error', () => {
      if (dictation !== recording) return;
      clearDictation();
      voiceStatus('Recording failed. Try again.');
      buttons();
    });
    recorder.start();
    recording.phase = 'recording';
    recording.timer = setTimeout(toggleDictation, 90_000);
    voiceStatus('Recording · up to 90 seconds');
  } catch (error) {
    if (dictation !== recording) return;
    clearDictation();
    voiceStatus(error.name === 'NotAllowedError' ? 'Allow microphone access in your browser and try again.' :
      error.name === 'NotFoundError' ? 'No microphone found.' : 'Could not start recording. Check your microphone and try again.');
  }
  buttons();
}

function cancelDictation() {
  clearDictation();
  voiceStatus();
  buttons();
}

$('dictate').addEventListener('click', toggleDictation);
$('cancel-dictation').addEventListener('click', cancelDictation);
window.addEventListener('pagehide', clearDictation);
document.addEventListener('visibilitychange', () => {
  if (document.hidden && dictation?.phase !== 'transcribing') cancelDictation();
});

async function request(path = '', data, base = api) {
  const options = data === undefined ? {} : {
    method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(data),
  };
  const response = await fetch(base + path, {...options, cache: 'no-store', credentials: 'omit'});
  const result = await response.json();
  if (!response.ok) {
    if (response.status === 403) {
      accessDenied = true;
      buttons();
      throw new Error('Open this page from your Tailscale device.');
    }
    throw new Error(result.detail || 'Codex chat is unavailable.');
  }
  return result;
}

const isArchived = thread => thread?.archived || thread?.archived_in_agenthop;

function renderRoster() {
  const search = $('search').value.trim().toLowerCase();
  const rows = threads.filter(thread => [thread.title, thread.cwd, thread.id, thread.model]
    .some(value => value?.toLowerCase().includes(search)));
  const active = rows.filter(thread => !isArchived(thread));
  const archived = rows.filter(isArchived);
  $('roster-status').textContent = active.length ? '' :
    search ? 'No matching active conversations.' : 'No active conversations.';
  $('archive-empty').hidden = Boolean(archived.length);
  $('archive-empty').textContent = search ? 'No matching archived conversations.' : 'No archived conversations.';
  const signature = JSON.stringify([selected, rows.map(
    thread => [thread.id, thread.title, thread.activity, thread.live, isArchived(thread), thread.model,
      thread.cwd, thread.can_archive, accessDenied || archiving.has(thread.id), deleting.has(thread.id)],
  )]);
  if (signature === rosterSignature) return;
  rosterSignature = signature;
  const focusedArchive = document.activeElement?.dataset.archiveId;
  function conversationLink(thread) {
    const row = document.createElement('li');
    const link = document.createElement('a');
    const title = document.createElement('strong');
    const meta = document.createElement('small');
    title.textContent = thread.title;
    const status = {running: 'Running', waiting: 'Waiting'}[thread.activity] ?? (thread.live ? 'Open' : '');
    const context = [thread.model || 'Model unavailable', thread.cwd].filter(Boolean).join(' · ');
    if (status) {
      const label = document.createElement('span');
      label.textContent = status;
      if (thread.activity === 'running') label.className = 'running-status';
      meta.append(label);
    }
    if (context) meta.append(status ? ' · ' + context : context);
    link.href = '#' + thread.id;
    if (thread.id === selected) link.setAttribute('aria-current', 'page');
    link.append(title, meta);
    row.append(link);
    const actions = document.createElement('div');
    actions.className = 'archive-actions';
    if (thread.can_archive) {
      const action = isArchived(thread) ? 'Unarchive chat' : 'Archive chat';
      const archive = document.createElement('button');
      archive.type = 'button';
      archive.className = 'archive-row';
      archive.dataset.archiveId = thread.id;
      archive.textContent = action;
      archive.setAttribute('aria-label', action + ': ' + thread.title);
      archive.disabled = accessDenied || archiving.has(thread.id) || deleting.has(thread.id);
      archive.addEventListener('click', () => archiveChat(thread.id, true));
      actions.append(archive);
    }
    if (isArchived(thread)) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'archive-row archive-delete';
      remove.textContent = 'Delete chat';
      remove.setAttribute('aria-label', 'Delete chat: ' + thread.title);
      remove.disabled = accessDenied || archiving.has(thread.id) || deleting.has(thread.id) ||
        ['running', 'waiting'].includes(thread.activity);
      remove.addEventListener('click', () => deleteArchivedChat(thread));
      actions.append(remove);
    }
    if (actions.childElementCount) row.append(actions);
    return row;
  }
  $('conversations').replaceChildren(...active.map(conversationLink));
  $('archived-conversations').replaceChildren(...archived.map(conversationLink));
  if (focusedArchive) document.querySelector(`[data-archive-id="${focusedArchive}"]`)?.focus({preventScroll: true});
  if ($('archived-conversations').querySelector('[aria-current]')) $('chat-archive').open = true;
}

async function refreshRoster() {
  if (accessDenied || loadingRoster) return;
  loadingRoster = true;
  const current = rosterVersion;
  try {
    const result = await request();
    if (current === rosterVersion) {
      threads = result.threads;
      renderRoster();
    }
  } catch (error) {
    $('roster-status').textContent = error.message;
  } finally {
    loadingRoster = false;
    if (current !== rosterVersion) refreshRoster();
  }
}

function showModel(data) {
  const label = $('model-name');
  label.hidden = !data?.model;
  label.textContent = data?.model ? [data.model, data.reasoning_effort].filter(Boolean).join(' · ') : '';
  label.title = label.textContent;
}

async function refreshDraftModel() {
  const current = revision;
  try {
    const data = await request('', undefined, '/agenthop/chat/api/model');
    if (revision === current && !selected) showModel(data);
  } catch {
    if (revision === current && !selected) showModel();
  }
}

function plainTextArea(text, label) {
  const field = document.createElement('textarea');
  field.className = 'message-text';
  field.setAttribute('aria-label', label);
  field.readOnly = true;
  field.rows = 4;
  field.value = text;
  return field;
}

function appendItem(item) {
  const article = document.createElement('article');
  article.className = 'message ' + item.kind;
  const heading = document.createElement('strong');
  heading.textContent = labels[item.kind];
  if (item.kind === 'commandExecution') {
    const box = document.createElement('details');
    box.dataset.item = item.id;
    const summary = document.createElement('summary');
    const command = document.createElement('pre');
    summary.textContent = [labels[item.kind], item.status, item.exit_code == null ? '' : 'exit ' + item.exit_code].filter(Boolean).join(' · ');
    command.textContent = item.text;
    box.append(summary, command);
    if (item.output) {
      const output = document.createElement('pre');
      output.textContent = item.output;
      box.append(output);
    }
    article.append(box);
  } else if (item.kind === 'agentMessage') {
    article.append(heading, plainTextArea(item.text, 'Codex reply'));
  } else {
    const body = document.createElement('p');
    body.textContent = item.text;
    article.append(heading, body);
    if (item.refined_prompt !== undefined && item.refined_prompt !== item.text) {
      const box = document.createElement('details');
      box.dataset.item = item.id;
      const summary = document.createElement('summary');
      summary.textContent = 'Prompt sent to Codex';
      box.append(summary, plainTextArea(item.refined_prompt, summary.textContent));
      article.append(box);
    }
  }
  return article;
}

function renderMessages(fromOlder = false) {
  const timeline = $('timeline');
  const distance = timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop;
  const all = [...new Map([...earlier, ...detail.items].map(item => [item.id, item])).values()];
  const queued = detail.queue.map(item => ({...item, kind: 'queued'}));
  const signature = JSON.stringify([all, queued]);
  if (signature === messageSignature) return;
  messageSignature = signature;
  const expanded = new Set([...$('messages').querySelectorAll('details[open]')].map(node => node.dataset.item));
  if (embedded) {
    const newest = all.findLast(item => item.kind === 'commandExecution')?.id;
    if (newest && newest !== lastAutoCommand) {
      expanded.delete(lastAutoCommand);
      expanded.add(newest);
      lastAutoCommand = newest;
    }
  }
  const nodes = [...all, ...queued].map(appendItem);
  if (!nodes.length) {
    const empty = document.createElement('p');
    empty.textContent = 'No messages in this conversation yet.';
    nodes.push(empty);
  }
  const oldHeight = timeline.scrollHeight;
  $('messages').replaceChildren(...nodes);
  $('messages').querySelectorAll('details').forEach(node => { node.open = expanded.has(node.dataset.item); });
  if (fromOlder) timeline.scrollTop += timeline.scrollHeight - oldHeight;
  else if (distance < 70) timeline.scrollTop = timeline.scrollHeight;
  updateLatest();
}

function updateLatest() {
  const timeline = $('timeline');
  $('latest').hidden = !embedded || timeline.scrollHeight - timeline.clientHeight - timeline.scrollTop < 70;
}

function buttons() {
  const row = threads.find(thread => thread.id === selected);
  const archived = detail?.archived ?? row?.archived;
  $('archive-chat').hidden = embedded || !detail?.can_archive;
  $('archive-chat').textContent = archived || (detail?.archived_in_agenthop ?? row?.archived_in_agenthop)
    ? 'Unarchive chat' : 'Archive chat';
  $('archive-chat').disabled = accessDenied || Boolean(posting) || archiving.has(selected) || deleting.has(selected);
  const saved = Boolean(detail?.read_only);
  $('prompt').disabled = accessDenied || (Boolean(selected) && !detail) || archived || detail?.managed || detail?.read_only;
  $('prompt').hidden = embedded && saved;
  $('send').hidden = embedded && saved;
  const voiceBlocked = $('prompt').disabled || Boolean(posting) || stopping;
  if (voiceBlocked && dictation) {
    clearDictation();
    voiceStatus();
  }
  const recordingVoice = dictation?.phase === 'recording';
  $('dictate').hidden = !canDictate || $('prompt').disabled;
  $('dictate').disabled = voiceBlocked || (Boolean(dictation) && !recordingVoice);
  $('dictate').textContent = recordingVoice ? 'Stop recording' : 'Record';
  $('dictate').toggleAttribute('data-recording', recordingVoice);
  $('cancel-dictation').hidden = !dictation;
  $('send').disabled = $('prompt').disabled || posting || stopping || Boolean(dictation) || !$('prompt').value.trim();
  const refining = posting === 'send';
  $('send').toggleAttribute('data-refining', refining);
  $('send').querySelector('.send-spinner').hidden = !refining;
  $('send-label').textContent = refining ? refiningLabel : 'Send';
  $('stop').hidden = !stopping && !refining && !startingTurn && !detail?.refining &&
    (detail?.managed || detail?.location !== 'live' || detail?.state !== 'active');
  $('stop').disabled = accessDenied || stopping || (Boolean(posting) && !refining);
  $('run-queue').hidden = detail?.managed || detail?.location !== 'live' || detail?.state !== 'idle' || !detail?.queue.length;
  $('run-queue').disabled = accessDenied || posting;
}

function showSendStatus(message = '', {hidden = false, error = false} = {}) {
  const status = $('send-status');
  status.classList.toggle('visually-hidden', hidden || !message);
  status.toggleAttribute('data-error', error);
  status.textContent = message;
}

async function refreshChat(older = false) {
  if (!selected || accessDenied || loading || (older && !cursor)) return;
  const current = revision;
  const currentArchive = archiveVersion;
  const expectedTurn = startingTurn;
  loading = true;
  try {
    const page = await request('/' + selected + (older ? '?cursor=' + encodeURIComponent(cursor) : ''));
    if (current !== revision) return;
    if (older) {
      earlier = [...page.items, ...earlier];
      cursor = page.next;
    } else {
      if (currentArchive !== archiveVersion && detail) {
        page.archived = detail.archived;
        page.archived_in_agenthop = detail.archived_in_agenthop;
      }
      if (Boolean(detail?.read_only) !== Boolean(page.read_only)) earlier = [];
      if (!detail || !earlier.length) cursor = page.next;
      detail = page;
      if (expectedTurn && expectedTurn === startingTurn) startingTurn = undefined;
      $('title').textContent = page.title;
      showModel(page.model ? page : {model: 'Model unavailable'});
      $('context').textContent = embedded ? '' : (page.cwd || '');
      if (!posting && !archiving.has(selected)) {
        const archived = page.archived ?? threads.find(thread => thread.id === selected)?.archived;
        const archivedHere = page.archived_in_agenthop ?? threads.some(thread => thread.id === selected && thread.archived_in_agenthop);
        $('chat-status').textContent = page.turn_error || (archived ? 'Archived in Codex.' : archivedHere ? 'Archived in AgentHop.' : page.managed ? 'Managed by Mail Desk.' :
          page.read_only ? (embedded ? 'This chat is offline. Use Resume all in the workspace controls to reply.' :
            'Viewing saved history. Open this conversation in Codex to continue.') :
          page.flags.includes('waitingOnApproval') ? 'Waiting for approval in the original Codex client.' :
          page.flags.includes('waitingOnUserInput') ? 'Waiting for input in the original Codex client.' :
          page.refining ? refiningLabel : page.state === 'active' ? 'Codex is working…' :
          page.state === 'systemError' ? 'Codex reported a session error.' :
          page.queue.length ? 'Waiting for Codex to pick up the message…' : '');
      }
    }
    $('older').hidden = !cursor;
    renderMessages(older);
  } catch (error) {
    if (current === revision) $('chat-status').textContent = error.message;
  } finally {
    if (current === revision) {
      loading = false;
      buttons();
    }
  }
}

function navigate({showDraft = false} = {}) {
  clearDictation();
  voiceStatus();
  const target = location.hash.slice(1);
  const embeddedDraft = embedded && target === 'new';
  if (embedded && selected) {
    const text = $('prompt').value;
    if (text) drafts.set(selected, {text, pendingDraft});
    else drafts.delete(selected);
  }
  selected = uuid.test(target) ? target : '';
  if (sessionView && !selected && !embeddedDraft) {
    if (!embedded) location.replace('/agenthop/');
    return;
  }
  if (embedded && selected) window.parent.postMessage({type: 'agenthop-session', id: selected}, location.origin);
  ++revision;
  detail = undefined;
  earlier = [];
  cursor = undefined;
  loading = false;
  posting = false;
  stopping = false;
  startingTurn = undefined;
  showSendStatus();
  const draft = drafts.get(selected);
  pendingDraft = draft?.pendingDraft;
  messageSignature = '';
  lastAutoCommand = undefined;
  $('messages').replaceChildren();
  $('prompt').value = draft?.text ?? '';
  $('older').hidden = true;
  $('title').textContent = selected ? 'Opening conversation…' : embeddedDraft ? 'New chat' : 'Codex';
  showModel();
  $('chat-status').textContent = '';
  $('context').textContent = '';
  document.body.toggleAttribute('data-show-list', !selected && !showDraft && !embeddedDraft);
  if (!selected) {
    const hint = document.createElement('p');
    hint.className = 'chat-intro';
    hint.textContent = embeddedDraft ? 'Send a message to start this Codex session.' :
      'Ask Codex to do something, or tell it which other session to check, message, start, or stop.';
    $('messages').append(hint);
    refreshDraftModel();
  }
  if (!sessionView) renderRoster();
  buttons();
  if (embeddedDraft) $('prompt').focus({preventScroll: true});
  refreshChat();
}

async function post(action, body, success) {
  const current = revision;
  posting = action;
  buttons();
  try {
    const result = await request('/' + selected + '/' + action, body);
    if (current !== revision) return;
    success(result);
  } catch (error) {
    if (current === revision) {
      if (action === 'send') showSendStatus(error.message, {error: true});
      else $('chat-status').textContent = error.message;
    }
    return;
  } finally {
    if (current === revision) {
      posting = false;
      buttons();
    }
  }
  refreshChat();
}

$('composer').addEventListener('submit', async event => {
  event.preventDefault();
  if ($('send').disabled) return;
  const text = $('prompt').value.trim();
  if (pendingDraft?.text !== text) pendingDraft = {text, requestId: crypto.randomUUID()};
  showSendStatus(refiningLabel, {hidden: true});
  if (!selected) {
    const current = revision;
    if (embedded) window.frameElement?.dispatchEvent(new Event('agenthop-draft-submitted'));
    posting = 'send';
    buttons();
    try {
      const thread = await request('', pendingDraft);
      if (current !== revision) return;
      if (thread.cancelled) {
        pendingDraft = undefined;
        showSendStatus('Prompt cancelled.');
        return;
      }
      history.replaceState(null, '', '#' + thread.id);
      navigate();
      startingTurn = thread.turn;
      buttons();
      showSendStatus('Message sent.');
      $('chat-status').textContent = 'Codex is working…';
      if (!sessionView) refreshRoster();
    } catch (error) {
      if (current === revision) showSendStatus(error.message, {error: true});
    } finally {
      if (current === revision) {
        posting = false;
        buttons();
      }
    }
    return;
  }
  post('send', pendingDraft, result => {
    pendingDraft = undefined;
    if (result.cancelled) {
      showSendStatus('Prompt cancelled.');
      return;
    }
    if ($('prompt').value.trim() === text) $('prompt').value = '';
    startingTurn = result.turn;
    showSendStatus(result.turn ? 'Message sent.' : 'Message queued.');
  });
});
$('stop').addEventListener('click', async () => {
  const current = revision;
  const requestId = posting === 'send' ? pendingDraft?.requestId : undefined;
  stopping = true;
  buttons();
  try {
    const result = await request(selected ? '/' + selected + '/stop' : '/stop', {requestId});
    if (current !== revision) return;
    if (result.cancelled) {
      showSendStatus('Prompt cancelled.');
    } else {
      $('chat-status').textContent = result.queued ? 'The message was already queued.' : 'Stop requested.';
    }
  } catch (error) {
    if (current === revision) showSendStatus(error.message, {error: true});
  } finally {
    if (current === revision) {
      stopping = false;
      buttons();
      refreshChat();
    }
  }
});
$('run-queue').addEventListener('click', () => post('run-queue', {}, () => { $('chat-status').textContent = 'Queue restarted.'; }));
async function archiveChat(id, fromRoster) {
  if (!id || accessDenied || archiving.has(id) || deleting.has(id)) return;
  const row = threads.find(thread => thread.id === id);
  const unarchive = fromRoster ? isArchived(row) : (detail?.archived ?? row?.archived) ||
    (detail?.archived_in_agenthop ?? row?.archived_in_agenthop);
  const status = $(fromRoster ? 'roster-archive-status' : 'chat-status');
  archiving.add(id);
  status.textContent = unarchive ? 'Unarchiving chat…' : 'Archiving chat…';
  renderRoster();
  buttons();
  try {
    const state = await request('/' + id + (unarchive ? '/unarchive' : '/archive'), {});
    ++rosterVersion;
    const currentRow = threads.find(thread => thread.id === id);
    if (currentRow) Object.assign(currentRow, state);
    if (detail && selected === id) {
      ++archiveVersion;
      Object.assign(detail, state);
    }
    status.textContent = unarchive ? 'Chat unarchived.' : fromRoster ? 'Chat moved to Archived.' : 'Archived in AgentHop.';
    renderRoster();
    if (!sessionView) {
      if (!unarchive) $('chat-archive').open = true;
      refreshRoster();
    }
    if (fromRoster && unarchive) $('conversations').querySelector(`a[href="#${id}"]`)?.focus({preventScroll: true});
    else if (fromRoster) $('chat-archive').querySelector('summary').focus();
    else if (selected === id) $('title').focus({preventScroll: true});
  } catch (error) {
    status.textContent = error.message;
    if (fromRoster) status.tabIndex = -1;
    if (fromRoster) status.focus();
  } finally {
    archiving.delete(id);
    renderRoster();
    buttons();
  }
}
async function deleteArchivedChat(thread) {
  const {id, title} = thread;
  if (accessDenied || deleting.has(id) || archiving.has(id) || ['running', 'waiting'].includes(thread.activity)) return;
  if (!window.confirm(`Delete “${title}” from AgentHop? Its forks will remain available.\n\nThis cannot be undone.`)) return;
  const status = $('roster-archive-status');
  deleting.add(id);
  status.textContent = 'Deleting chat…';
  renderRoster();
  buttons();
  try {
    await request('/' + id + '/delete', {confirm: id});
    ++rosterVersion;
    threads = threads.filter(row => row.id !== id);
    if (selected === id) {
      history.replaceState(null, '', location.pathname + location.search);
      navigate();
    }
    status.textContent = 'Chat deleted.';
    $('chat-archive').querySelector('summary').focus();
    refreshRoster();
  } catch (error) {
    status.textContent = error.message;
    status.tabIndex = -1;
    status.focus();
  } finally {
    deleting.delete(id);
    renderRoster();
    buttons();
  }
}
$('archive-chat').addEventListener('click', () => archiveChat(selected, false));
$('older').addEventListener('click', () => refreshChat(true));
$('timeline').addEventListener('scroll', updateLatest);
$('latest').addEventListener('click', () => {
  const timeline = $('timeline');
  timeline.scrollTop = timeline.scrollHeight;
  refreshChat();
});
$('back').addEventListener('click', () => {
  cancelDictation();
  document.body.setAttribute('data-show-list', '');
});
function newChat() {
  history.pushState(null, '', location.pathname);
  navigate({showDraft: true});
  $('prompt').focus();
}
$('new-chat').addEventListener('click', newChat);
$('new-from-list').addEventListener('click', newChat);
$('chat-roster').addEventListener('click', event => {
  if (event.target.closest('a')?.hash === location.hash) document.body.removeAttribute('data-show-list');
});
$('prompt').addEventListener('input', buttons);
$('search').addEventListener('input', renderRoster);
window.addEventListener('hashchange', navigate);
window.addEventListener('message', event => {
  if (embedded && event.origin === location.origin && event.source === window.parent &&
      event.data?.type === 'agenthop-hide-chat' && dictation) cancelDictation();
  if (embedded && !selected && event.origin === location.origin && event.source === window.parent &&
      event.data?.type === 'agenthop-account-changed') refreshDraftModel();
});
document.body.toggleAttribute('data-session-view', sessionView);
document.body.toggleAttribute('data-embedded', embedded);
$('chat-roster').hidden = sessionView;
$('new-chat').hidden = sessionView;
$('back-to-sessions').hidden = !sessionView || embedded;
if (!sessionView) {
  refreshRoster();
  setInterval(() => { if (!document.hidden) refreshRoster(); }, 5000);
}
navigate();
setInterval(() => { if (!document.hidden) refreshChat(); }, 2500);
