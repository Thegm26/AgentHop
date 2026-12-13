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
let detail;
let earlier = [];
let cursor;
let loading = false;
let posting = false;
let accessDenied = false;
let rosterSignature = '';
let loadingRoster = false;
let messageSignature = '';
let pendingDraft;
let resumeFeedback;
let lastAutoCommand;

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

function renderRoster() {
  const search = $('search').value.trim().toLowerCase();
  const rows = threads.filter(thread => [thread.title, thread.cwd, thread.id, ...(thread.profiles ?? [])]
    .some(value => value?.toLowerCase().includes(search)));
  $('roster-status').textContent = rows.length ? '' : 'No matching conversations.';
  const signature = JSON.stringify([selected, rows.map(
    ({id, title, activity, live, archived, profiles, cwd}) => [id, title, activity, live, archived, profiles, cwd],
  )]);
  if (signature === rosterSignature) return;
  rosterSignature = signature;
  $('conversations').replaceChildren(...rows.map(thread => {
    const row = document.createElement('li');
    const link = document.createElement('a');
    const title = document.createElement('strong');
    const meta = document.createElement('small');
    title.textContent = thread.title;
    const status = {running: 'Running', waiting: 'Waiting'}[thread.activity] ?? (thread.live ? 'Open' : '');
    const context = [thread.archived ? 'Archived' : '', ...(thread.profiles ?? []), thread.cwd]
      .filter(Boolean).join(' · ');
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
    return row;
  }));
}

async function refreshRoster() {
  if (accessDenied || loadingRoster) return;
  loadingRoster = true;
  try {
    threads = (await request()).threads;
    renderRoster();
  } catch (error) {
    $('roster-status').textContent = error.message;
  } finally {
    loadingRoster = false;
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

function appendItem(item) {
  const article = document.createElement('article');
  article.className = 'message ' + item.kind;
  const heading = document.createElement('strong');
  const body = document.createElement('p');
  heading.textContent = labels[item.kind];
  if (item.kind === 'agentMessage') {
    const links = /\[([^\]\n]+)\]\(https:\/\/gm26\.tail27b749\.ts\.net\/agenthop\/chat#([0-9a-f-]{36})\)/g;
    let tail = 0;
    for (const match of item.text.matchAll(links)) {
      if (!uuid.test(match[2])) continue;
      body.append(item.text.slice(tail, match.index));
      const link = document.createElement('a');
      link.href = '#' + match[2];
      link.textContent = match[1];
      body.append(link);
      tail = match.index + match[0].length;
    }
    body.append(item.text.slice(tail));
  } else {
    body.textContent = item.text;
  }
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
  } else {
    article.append(heading, body);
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
  const archived = detail?.archived ?? threads.find(thread => thread.id === selected)?.archived;
  const saved = Boolean(detail?.read_only);
  $('prompt').disabled = accessDenied || (Boolean(selected) && !detail) || archived || detail?.managed || detail?.read_only;
  $('prompt').hidden = embedded && saved;
  $('send').hidden = embedded && saved;
  $('resume-chat').hidden = !embedded || !saved || archived || detail?.managed;
  $('resume-chat').disabled = accessDenied || Boolean(resumeFeedback?.busy);
  $('send').disabled = $('prompt').disabled || posting || !$('prompt').value.trim();
  $('stop').hidden = detail?.managed || detail?.location !== 'live' || detail?.state !== 'active';
  $('stop').disabled = accessDenied || posting;
  $('run-queue').hidden = detail?.managed || detail?.location !== 'live' || detail?.state !== 'idle' || !detail?.queue.length;
  $('run-queue').disabled = accessDenied || posting;
}

async function refreshChat(older = false) {
  if (!selected || accessDenied || loading || (older && !cursor)) return;
  const current = revision;
  loading = true;
  try {
    const page = await request('/' + selected + (older ? '?cursor=' + encodeURIComponent(cursor) : ''));
    if (current !== revision) return;
    if (older) {
      earlier = [...page.items, ...earlier];
      cursor = page.next;
    } else {
      if (Boolean(detail?.read_only) !== Boolean(page.read_only)) earlier = [];
      if (!detail || !earlier.length) cursor = page.next;
      detail = page;
      if (!page.read_only) resumeFeedback = undefined;
      $('title').textContent = page.title;
      showModel(page);
      $('context').textContent = embedded ? (page.profile || '') : [page.cwd, page.profile].filter(Boolean).join(' · ');
      if (!posting) {
        const archived = page.archived ?? threads.find(thread => thread.id === selected)?.archived;
        $('chat-status').textContent = page.turn_error || (archived ? 'Archived in Codex.' : page.managed ? 'Managed by Mail Desk.' :
          page.read_only ? (resumeFeedback?.message || (embedded ? 'This chat is offline. Resume it to reply.' :
            'Viewing saved history. Open this conversation in Codex to continue.')) :
          page.flags.includes('waitingOnApproval') ? 'Waiting for approval in the original Codex client.' :
          page.flags.includes('waitingOnUserInput') ? 'Waiting for input in the original Codex client.' :
          page.state === 'active' ? 'Codex is working…' : page.state === 'systemError' ? 'Codex reported a session error.' :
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
  resumeFeedback = undefined;
  earlier = [];
  cursor = undefined;
  loading = false;
  posting = false;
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
  posting = true;
  buttons();
  try {
    const result = await request('/' + selected + '/' + action, body);
    if (current === revision) success(result);
    await refreshChat();
  } catch (error) {
    if (current === revision) $('chat-status').textContent = error.message;
  } finally {
    if (current === revision) {
      posting = false;
      buttons();
    }
  }
}

$('composer').addEventListener('submit', async event => {
  event.preventDefault();
  if ($('send').disabled) return;
  const text = $('prompt').value.trim();
  if (pendingDraft?.text !== text) pendingDraft = {text, requestId: crypto.randomUUID()};
  if (!selected) {
    const current = revision;
    posting = true;
    buttons();
    try {
      const thread = await request('', pendingDraft);
      if (current !== revision) return;
      history.replaceState(null, '', '#' + thread.id);
      navigate();
      $('chat-status').textContent = 'Codex is working…';
      if (!sessionView) refreshRoster();
    } catch (error) {
      if (current === revision) {
        $('chat-status').textContent = error.message;
        posting = false;
        buttons();
      }
    }
    return;
  }
  post('send', pendingDraft, result => {
    if ($('prompt').value.trim() === text) $('prompt').value = '';
    pendingDraft = undefined;
    $('chat-status').textContent = result.turn ? 'Codex is working…' : 'Message queued.';
  });
});
$('stop').addEventListener('click', () => post('stop', {}, () => { $('chat-status').textContent = 'Stop requested.'; }));
$('run-queue').addEventListener('click', () => post('run-queue', {}, () => { $('chat-status').textContent = 'Queue restarted.'; }));
$('older').addEventListener('click', () => refreshChat(true));
$('resume-chat').addEventListener('click', () => {
  if ($('resume-chat').hidden || $('resume-chat').disabled) return;
  resumeFeedback = {busy: true, message: 'Checking the selected account…'};
  $('chat-status').textContent = resumeFeedback.message;
  buttons();
  window.parent.postMessage({type: 'agenthop-resume', id: selected}, location.origin);
});
$('timeline').addEventListener('scroll', updateLatest);
$('latest').addEventListener('click', () => {
  const timeline = $('timeline');
  timeline.scrollTop = timeline.scrollHeight;
  refreshChat();
});
$('back').addEventListener('click', () => { document.body.setAttribute('data-show-list', ''); });
function newChat() {
  history.pushState(null, '', location.pathname);
  navigate({showDraft: true});
  $('prompt').focus();
}
$('new-chat').addEventListener('click', newChat);
$('new-from-list').addEventListener('click', newChat);
$('conversations').addEventListener('click', event => {
  if (event.target.closest('a')?.hash === location.hash) document.body.removeAttribute('data-show-list');
});
$('prompt').addEventListener('input', buttons);
$('search').addEventListener('input', renderRoster);
window.addEventListener('hashchange', navigate);
window.addEventListener('message', event => {
  if (embedded && !selected && event.origin === location.origin && event.source === window.parent &&
      event.data?.type === 'agenthop-account-changed') refreshDraftModel();
  if (embedded && selected && event.origin === location.origin && event.source === window.parent &&
      event.data?.type === 'agenthop-resume-status' && event.data.id === selected && detail?.read_only) {
    resumeFeedback = event.data;
    $('chat-status').textContent = resumeFeedback.message;
    buttons();
    if (!resumeFeedback.busy) refreshChat();
  }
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
