(() => {
  if (new URLSearchParams(location.search).get("view") === "nora") return;
  const $ = id => document.getElementById(id);
  const threadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const statuses = {running: "Running", waiting: "Waiting", open: "Open", error: "Error"};
  const isArchived = row => row?.archived || row?.archived_in_agenthop;
  const panes = [];
  let nextDraftKey = 0;
  const board = $("session-workspace").closest("main");
  const mobile = matchMedia("(max-width: 44rem), (max-width: 66rem) and (max-height: 32rem) and (pointer: coarse)");
  let mobilePane = null;
  let mobileListSignature = "";
  const deleted = new Set();
  const unarchiving = new Set();
  const deleting = new Set();
  const dismissKey = "agenthop.dismissed-unsaved-chats";
  const noraKey = "agenthop.nora.thread";
  const dismissed = new Set();
  const linkedId = new URLSearchParams(location.search).get("session");
  const orderKey = "agenthop.session-pane-order";
  let savedOrder = [];
  try {
    const stored = JSON.parse(localStorage.getItem(orderKey));
    if (Array.isArray(stored)) savedOrder = stored.filter(id => typeof id === "string" && threadId.test(id));
    const hidden = JSON.parse(localStorage.getItem(dismissKey));
    if (Array.isArray(hidden)) hidden.filter(id => typeof id === "string" && threadId.test(id)).forEach(id => dismissed.add(id));
  } catch {
    // The open board still keeps its order when browser storage is unavailable.
  }
  function addPane() {
    const pane = $("session-pane").content.firstElementChild.cloneNode(true);
    pane.setAttribute("aria-label", "Codex session");
    const slot = {id: "", pane, frame: pane.querySelector("iframe"),
      archive: pane.querySelector(".archive-session"), remove: pane.querySelector(".delete-session"),
      draftKey: `draft-${++nextDraftKey}`,
      status: pane.querySelector(".switch-status"), busy: false, pending: null};
    slot.frame.addEventListener("agenthop-draft-submitted", () => { slot.submitted = true; });
    slot.archive.addEventListener("click", () => archiveChat(slot));
    slot.remove.addEventListener("click", () => deleteChat(slot));
    $("session-workspace").append(pane);
    panes.push(slot);
    return slot;
  }
  let rows = new Map();
  let noraThread;
  let activeRows = [];
  let unlinkedTerminals = [];
  const terminalPanes = new Map();
  let titleCounts = new Map();
  let accounts = new Map();
  let selectedAccount;
  let loading = false;
  let loadingUsage = false;
  let switchingAccount = false;
  let resumingAll = false;
  let accountRevision = 0;
  let accountListSignature = "";
  let snapshot = "";
  let overviewVersion = 0;
  let archiveSignature = "";
  const desktopButton = $("desktop-controls");
  let desktopHidden = null;
  let desktopBusy = false;

  async function updateDesktop(action) {
    if (desktopBusy) return;
    desktopBusy = true;
    desktopButton.disabled = true;
    const status = $("desktop-status");
    const previousLabel = desktopButton.textContent;
    if (action) desktopButton.textContent = action === "hide" ? "Blacking out…" : "Restoring…";
    let error = "";
    try {
      const state = await request("desktop-controls", action ? {action} : undefined);
      desktopHidden = state.hidden;
    } catch (failure) {
      error = failure.message;
      if (action) {
        try {
          desktopHidden = (await request("desktop-controls")).hidden;
        } catch {
          // A temporary connection failure should leave the last known action available.
        }
      }
    } finally {
      desktopButton.textContent = desktopHidden === null ? previousLabel :
        desktopHidden ? "Restore screen & input" : "Black out & lock input";
      desktopButton.disabled = desktopHidden === null;
      status.textContent = error || (desktopHidden ? "Use this button from your phone to restore the laptop." : "");
      status.hidden = !status.textContent;
      desktopBusy = false;
    }
  }

  function element(tag, value, className) {
    const node = document.createElement(tag);
    if (value) node.textContent = value;
    if (className) node.className = className;
    return node;
  }

  function limits(account) {
    if (!account || (account.five_hour_used == null && account.weekly_used == null)) return "Usage unavailable";
    const left = value => value == null ? "—" : `${100 - value}% left`;
    return `5h ${left(account.five_hour_used)} · Week ${left(account.weekly_used)}`;
  }

  function sessionLabel(row) {
    return titleCounts.get(row.title) > 1 ? `${row.title} · ${row.id.slice(-8)}` : row.title;
  }

  function displayAccounts(data) {
    accounts = new Map(data.accounts.map(account => [account.id, account]));
    selectedAccount = data.accounts.find(account => account.active);
    $("usage-status").textContent = data.accounts.length ? "" : "No Codex accounts available.";
  }

  function renderAccounts() {
    const list = $("available-accounts");
    const options = [...accounts.values()];
    const signature = JSON.stringify([options, switchingAccount, resumingAll]);
    if (signature === accountListSignature) return;
    accountListSignature = signature;
    const focused = document.activeElement?.dataset.account;
    list.replaceChildren(...options.map(account => {
      const item = element("li");
      const description = element("div");
      const details = [account.duplicate ? "Duplicate account" : !account.authenticated ? "Sign-in required" : limits(account)];
      if (account.recommended) details.push("Suggested profile");
      if (account.status === "blocked") {
        details.push("Limit reached");
        const reset = account.unblock_at == null ? "Unblock time unavailable" :
          account.unblock_at <= Date.now() ? "Reset due · refresh usage" :
            `Expected unblock ${new Date(account.unblock_at).toLocaleString(undefined, {month: "short", day: "numeric", hour: "numeric", minute: "2-digit"})}`;
        details.push(reset);
      } else if (account.status === "error" && account.authenticated && !account.duplicate) {
        details.push("Usage check failed");
      }
      description.append(element("strong", account.id), element("small", details.join(" · ")));
      item.append(description);
      if (account.active) {
        item.append(element("span", "Selected", "account-selected"));
      } else if (account.selectable) {
        const button = element("button", "Switch");
        button.type = "button";
        button.dataset.account = account.id;
        button.setAttribute("aria-label", `Switch to ${account.id}`);
        button.disabled = switchingAccount || resumingAll;
        button.addEventListener("click", () => switchAccount(account.id));
        item.append(button);
      }
      return item;
    }));
    if (focused && !switchingAccount) {
      const button = [...list.querySelectorAll("button")].find(node => node.dataset.account === focused);
      (button ?? $("account-menu").querySelector("summary")).focus({preventScroll: true});
    }
  }

  function setStatus(slot, message) {
    slot.status.textContent = message;
    slot.status.hidden = !message;
  }

  function selectChat(slot, row, {fromFrame = false} = {}) {
    if (!row || !threadId.test(row.id) || slot.id === row.id) return;
    slot.id = row.id;
    slot.pane.setAttribute("aria-label", sessionLabel(row));
    slot.frame.title = sessionLabel(row);
    setStatus(slot, "");
    if (!fromFrame) {
      const url = "/agenthop/chat?view=embedded#" + row.id;
      if (slot.frame.hidden) slot.frame.src = url;
      else slot.frame.contentWindow.location.replace(url);
    }
    slot.frame.hidden = false;
    if (row.id === linkedId && !mobilePane) {
      showMobilePane(slot.pane);
      if (!mobile.matches) slot.pane.scrollIntoView?.({block: "nearest"});
    }
  }

  function open(slot, row, options) {
    selectChat(slot, row, options);
    render();
  }

  function showMobilePane(pane) {
    setMobileActions(false);
    mobilePane?.classList.remove("mobile-selected-pane");
    mobilePane = pane;
    pane?.classList.add("mobile-selected-pane");
    board.toggleAttribute("data-mobile-chat", Boolean(pane));
    if (pane && mobile.matches) $("mobile-session-back").focus();
  }

  function setMobileActions(open) {
    board.toggleAttribute("data-mobile-actions", open);
    $("mobile-chat-actions").setAttribute("aria-expanded", String(open));
  }

  function renderMobileList() {
    const list = $("mobile-session-list");
    if (mobilePane && !mobilePane.isConnected) showMobilePane(null);
    const entries = panes.map(slot => {
      const row = rows.get(slot.id);
      return {id: slot.id || slot.draftKey, pane: slot.pane, title: row ? sessionLabel(row) : slot.frame.title,
        state: slot.id ? row?.state || "saved" : "draft",
        model: slot.id ? row?.model || "Model unavailable" : ""};
    });
    for (const terminal of unlinkedTerminals) {
      if (!terminalPanes.has(terminal.pid)) continue;
      entries.push({id: `terminal-${terminal.pid}`, pane: terminalPanes.get(terminal.pid),
        title: "Local Codex terminal",
        state: "open", model: "Model unavailable"});
    }
    const signature = JSON.stringify(entries.map(({id, title, state, model}) => [id, title, state, model]));
    if (signature === mobileListSignature) return;
    mobileListSignature = signature;
    const focused = document.activeElement?.dataset.sessionKey;
    list.replaceChildren(...entries.map(entry => {
      const item = element("li");
      const button = element("button", "", "mobile-session-item");
      button.type = "button";
      button.dataset.sessionKey = entry.id;
      const title = element("span", entry.title, "mobile-session-title");
      if (entry.model) title.append(element("small", entry.model));
      const status = statuses[entry.state] ?? (entry.state === "draft" ? "Draft" : "Saved");
      button.append(title, element("span", status, `mobile-session-status session-${entry.state}`));
      button.addEventListener("click", () => showMobilePane(entry.pane));
      item.append(button);
      return item;
    }));
    if (focused) [...list.querySelectorAll("button")].find(button => button.dataset.sessionKey === focused)?.focus({preventScroll: true});
  }

  function renderArchive() {
    const archived = [...rows.values()].filter(row => isArchived(row) && !row.parent && !row.is_agent && !deleted.has(row.id));
    const signature = JSON.stringify(archived.map(({id, title, can_archive, state}) => [id, title, can_archive, state, unarchiving.has(id), deleting.has(id)]));
    if (signature === archiveSignature) return;
    archiveSignature = signature;
    $("board-archive-empty").hidden = Boolean(archived.length);
    $("board-archived-chats").replaceChildren(...archived.map(row => {
      const item = element("li");
      const link = element("a", row.title);
      link.href = "/agenthop/chat#" + row.id;
      item.append(link);
      const actions = element("div", "", "archive-actions");
      if (row.can_archive) {
        const button = element("button", "Unarchive chat");
        button.type = "button";
        button.disabled = unarchiving.has(row.id) || deleting.has(row.id);
        button.setAttribute("aria-label", `Unarchive chat: ${row.title}`);
        button.addEventListener("click", () => unarchiveChat(row.id));
        actions.append(button);
      }
      const remove = element("button", "Delete chat", "archive-delete");
      remove.type = "button";
      remove.disabled = unarchiving.has(row.id) || deleting.has(row.id) || ["running", "waiting"].includes(row.state);
      remove.setAttribute("aria-label", `Delete chat: ${row.title}`);
      remove.addEventListener("click", () => deleteSavedChat(row.id, row.title));
      actions.append(remove);
      item.append(actions);
      return item;
    }));
  }

  function render() {
    renderAccounts();
    renderArchive();
    for (const slot of [...panes]) {
      if (slot.id === noraThread || rows.get(slot.id)?.empty_failed_chat ||
          (isArchived(rows.get(slot.id)) && !slot.resuming)) removePane(slot);
    }
    const replacements = new Map(activeRows.filter(row => row.forked_from && row.forked_from !== linkedId &&
      rows.get(row.forked_from)?.archived_in_agenthop && !rows.get(row.forked_from).state).map(row => [row.forked_from, row]));
    for (const slot of [...panes]) {
      const replacement = replacements.get(slot.id);
      if (!replacement || slot.busy || slot.pending) continue;
      const existing = panes.find(pane => pane.id === replacement.id);
      if (existing) {
        if (mobilePane === slot.pane) showMobilePane(existing.pane);
        removePane(slot);
      } else {
        selectChat(slot, replacement);
      }
    }
    const used = new Set(panes.map(pane => pane.id));
    const restored = [...new Set([...savedOrder, linkedId, ...unlinkedTerminals.map(item => item.last_requested_thread)])]
      .map(id => replacements.get(id) ?? rows.get(id))
      .filter(row => row && !isArchived(row) && !row.parent && !row.is_agent && !row.empty_failed_chat && !dismissed.has(row.id));
    const ordered = [...new Map([...restored, ...activeRows].map(row => [row.id, row])).values()];
    for (const row of ordered) {
      if (!used.has(row.id) && !deleted.has(row.id)) selectChat(addPane(), row);
    }
    const ids = panes.map(pane => pane.id).filter(Boolean);
    if (snapshot && ids.join() !== savedOrder.join()) {
      savedOrder = ids;
      try {
        localStorage.setItem(orderKey, JSON.stringify(ids));
      } catch {
        // Storage is optional for the current page.
      }
    }
    const unnamedTerminals = unlinkedTerminals.filter(terminal => !terminal.last_requested_thread || deleted.has(terminal.last_requested_thread));
    const terminalIds = new Set(unnamedTerminals.map(terminal => terminal.pid));
    for (const [pid, pane] of terminalPanes) {
      if (terminalIds.has(pid)) continue;
      pane.remove();
      terminalPanes.delete(pid);
    }
    for (const terminal of unnamedTerminals) {
      if (terminalPanes.has(terminal.pid)) continue;
      const pane = element("section", "", "session-pane terminal-pane");
      pane.append(element("h2", "Local Codex terminal"), element("p", "Model unavailable", "session-note"),
        element("p", "No live chat detected for this terminal.", "session-note"));
      terminalPanes.set(terminal.pid, pane);
      $("session-workspace").append(pane);
    }
    $("session-workspace").classList.toggle("four-panes", panes.length + terminalPanes.size === 4);
    for (const slot of panes) {
      const current = rows.get(slot.id);
      const stateLabel = slot.pane.querySelector(".pane-state");
      stateLabel.hidden = !current || Boolean(current.state);
      stateLabel.textContent = unlinkedTerminals.some(terminal => terminal.last_requested_thread === slot.id)
        ? "Saved · last requested in terminal" : "Saved";
      slot.archive.hidden = !current?.can_archive || isArchived(current);
      slot.archive.disabled = slot.busy || resumingAll || Boolean(slot.pending);
      slot.remove.hidden = !slot.id;
      slot.remove.textContent = current?.ephemeral ? "Dismiss" : "Delete chat";
      slot.remove.disabled = slot.busy || switchingAccount || resumingAll || Boolean(slot.pending) ||
        !slot.id || ["running", "waiting"].includes(current?.state);
      slot.remove.title = current?.ephemeral ? "Hide this unsaved chat from the board" :
        slot.remove.disabled && current?.state ? "Delete is available after the current turn ends" : "Delete this chat from AgentHop";
      const agents = [...rows.values()].filter(child => child.parent === slot.id && child.is_agent &&
        ["running", "waiting", "error"].includes(child.state));
      const label = slot.pane.querySelector(".pane-subagents");
      label.hidden = !agents.length;
      label.textContent = `${agents.length === 1 ? "Subagent" : "Subagents"}: ` + agents.map(child => {
        const status = child.state === "error" && child.usage_limit_exceeded
          ? "Usage limit reached"
          : statuses[child.state];
        const details = [child.role, child.model, status].filter(Boolean).join(" · ");
        return details ? `${child.title} (${details})` : child.title;
      }).join(", ");
    }
    const sessions = openSessions();
    $("resume-all").disabled = switchingAccount || resumingAll || !selectedAccount?.authenticated ||
      !sessions.length || sessions.some(slot => slot.busy || slot.pending);
    renderMobileList();
  }

  async function request(path, body, base = "/agenthop/api/") {
    const options = body === undefined ? {} : {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)};
    const response = await fetch(base + path, {...options, cache: "no-store"});
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(data.detail || "AgentHop is unavailable.");
      error.canFork = data.canFork === true;
      throw error;
    }
    return data;
  }

  function renderResources(data) {
    const highLoad = 85;
    function resourceRow(name, value, unit) {
      const row = document.createElement("div");
      const label = document.createElement("dt");
      const amount = document.createElement("dd");
      label.textContent = name;
      label.title = name;
      amount.textContent = value == null ? "—" : `${value}${unit}`;
      row.append(label, amount);
      return row;
    }
    const rows = [];
    for (const [name, value] of Object.entries(data.metrics)) {
      const row = resourceRow(name, value, "%");
      rows.push(row);
      if (value == null || value < highLoad) continue;
      row.lastElementChild.dataset.high = "";
      const top = name === "CPU" ? data.cpu[0] : name === "RAM" ? data.ram[0] : null;
      if (top) {
        const consumer = resourceRow(top.name, top.value, name === "CPU" ? "%" : " MB");
        consumer.className = "resource-consumer";
        rows.push(consumer);
      }
    }
    $("resources-metrics").replaceChildren(...rows);
  }

  async function refreshResources() {
    try {
      const data = await request("system-resources");
      renderResources(data);
      $("resources-status").textContent = "";
    } catch {
      $("resources-metrics").replaceChildren();
      $("resources-status").textContent = "Unavailable";
    } finally {
      setTimeout(() => { if (document.hidden) waitForResourceVisibility(); else refreshResources(); }, 5000);
    }
  }

  function waitForResourceVisibility() {
    if (!document.hidden) refreshResources();
    else setTimeout(waitForResourceVisibility, 5000);
  }

  function removePane(slot) {
    const pending = slot.pending;
    slot.pending = null;
    pending?.onReconnect?.("unconfirmed");
    slot.pane.remove();
    panes.splice(panes.indexOf(slot), 1);
    if (mobilePane === slot.pane) showMobilePane(null);
  }

  function removeDeletedChats(ids) {
    for (const id of ids) deleted.add(id);
    activeRows = activeRows.filter(row => !deleted.has(row.id));
    for (const pane of [...panes]) {
      if (deleted.has(pane.id)) removePane(pane);
    }
    $("sessions-status").textContent = activeRows.length || unlinkedTerminals.length ? "" : "No active sessions";
  }

  async function archiveChat(slot) {
    if (slot.archive.hidden || slot.archive.disabled) return;
    const id = slot.id;
    slot.busy = true;
    setStatus(slot, "Archiving chat…");
    render();
    try {
      await request(`${id}/archive`, {}, "/agenthop/chat/api/threads/");
      ++overviewVersion;
      const row = rows.get(id);
      if (row) row.archived_in_agenthop = true;
      activeRows = activeRows.filter(row => row.id !== id);
      render();
      const archive = $("board-archive");
      archive.open = true;
      archive.querySelector("summary").focus();
      refresh();
    } catch (error) {
      setStatus(slot, error.message);
    } finally {
      slot.busy = false;
      render();
    }
  }

  async function unarchiveChat(id) {
    if (unarchiving.has(id) || deleting.has(id)) return;
    const status = $("board-archive-status");
    unarchiving.add(id);
    status.textContent = "Unarchiving chat…";
    renderArchive();
    try {
      const state = await request(`${id}/unarchive`, {}, "/agenthop/chat/api/threads/");
      ++overviewVersion;
      const row = rows.get(id);
      if (row) {
        Object.assign(row, state);
        const slot = panes.find(pane => pane.id === id) ?? addPane();
        open(slot, row);
        showMobilePane(slot.pane);
        if (!mobile.matches) slot.frame.focus();
      }
      status.textContent = "Chat unarchived.";
      refresh();
    } catch (error) {
      status.textContent = error.message;
      $("board-archive").querySelector("summary").focus();
    } finally {
      unarchiving.delete(id);
      renderArchive();
    }
  }

  async function deleteChat(slot) {
    if (slot.remove.disabled || !slot.id) return;
    const id = slot.id;
    if (rows.get(id)?.ephemeral) {
      dismissed.add(id);
      try {
        localStorage.setItem(dismissKey, JSON.stringify([...dismissed]));
      } catch {
        // The current page still remembers the dismissal.
      }
      activeRows = activeRows.filter(row => row.id !== id);
      removePane(slot);
      $("sessions-status").textContent = activeRows.length || unlinkedTerminals.length ? "" : "No active sessions";
      $("new-session").focus();
      render();
      return;
    }
    await deleteSavedChat(id, slot.frame.title, slot);
  }

  async function deleteSavedChat(id, title, slot) {
    if (deleting.has(id) || unarchiving.has(id) || ["running", "waiting"].includes(rows.get(id)?.state)) return;
    if (!window.confirm(`Delete “${title}” from AgentHop? Its forks will remain available.\n\nThis cannot be undone.`)) return;
    const status = text => slot ? setStatus(slot, text) : $("board-archive-status").textContent = text;
    deleting.add(id);
    if (slot) slot.busy = true;
    status("Deleting chat…");
    render();
    try {
      await request(`${id}/delete`, {confirm: id}, "/agenthop/chat/api/threads/");
      ++overviewVersion;
      removeDeletedChats([id]);
      if (!slot) status("Chat deleted.");
      (slot ? $("new-session") : $("board-archive").querySelector("summary")).focus();
      refresh();
    } catch (error) {
      status(error.message);
      refresh();
    } finally {
      deleting.delete(id);
      if (slot) slot.busy = false;
      render();
    }
  }

  function openSessions() {
    return panes.filter(slot => {
      const row = rows.get(slot.id);
      return slot.id && !row?.ephemeral && !isArchived(row);
    });
  }

  async function resumeAll() {
    if ($("resume-all").disabled) return;
    const account = selectedAccount.id;
    const revision = accountRevision;
    const sessions = openSessions().map(slot => ({slot, id: slot.id}));
    const status = $("resume-all-status");
    const counts = {connected: 0, pending: 0, unconfirmed: 0, failed: 0, originalKept: 0};
    function showResults() {
      if (resumingAll || revision !== accountRevision) return;
      const summary = [`${counts.connected} open on ${account}`];
      if (counts.pending) summary.push(`${counts.pending} reconnecting`);
      if (counts.unconfirmed) summary.push(`${counts.unconfirmed} unconfirmed. See session details`);
      if (counts.failed) summary.push(`${counts.failed} failed. See session details`);
      if (counts.originalKept) summary.push(`Deletion unconfirmed for ${counts.originalKept} original ${counts.originalKept === 1 ? "chat" : "chats"}. See session details`);
      status.textContent = summary.join(" · ") + ".";
    }
    resumingAll = true;
    render();
    try {
      for (const [index, {slot, id}] of sessions.entries()) {
        status.textContent = `Resuming ${index + 1} of ${sessions.length} on ${account}…`;
        if (slot.id !== id || !slot.pane.isConnected || isArchived(rows.get(id))) {
          counts.unconfirmed++;
          continue;
        }
        const result = await resume(slot, account, outcome => {
          counts.pending--;
          counts[outcome]++;
          showResults();
        });
        if (result === "originalKept") {
          counts.originalKept++;
          counts.connected++;
        } else {
          counts[result ?? "failed"]++;
        }
      }
    } finally {
      resumingAll = false;
      showResults();
      render();
    }
  }

  async function resume(slot, account, onReconnect) {
    if (slot.busy || switchingAccount || slot.pending || !slot.id || !slot.pane.isConnected) return;
    slot.resuming = true;
    slot.busy = true;
    setStatus(slot, `Resuming with ${account}…`);
    render();
    try {
      const session = slot.id;
      const payload = {session, account};
      let result;
      let deletionError;
      try {
        result = await request("session-resume", payload);
      } catch (error) {
        if (!error.canFork) throw error;
        if (slot.forkRequest?.account !== account || slot.forkRequest?.session !== session) {
          slot.forkRequest = {account, session, id: crypto.randomUUID()};
        }
        result = await request("session-resume", {...payload, forkRequest: slot.forkRequest.id});
      }
      if (result.status === "connected") {
        setStatus(slot, `Already open on ${result.account}.`);
      } else if (result.status === "forked" || result.status === "forked_started") {
        const deleteOriginal = result.status === "forked_started" &&
          threadId.test(result.session) && result.session !== session;
        if (deleteOriginal) {
          try {
            await request(`${session}/delete`, {confirm: session}, "/agenthop/chat/api/threads/");
          } catch (error) {
            deletionError = error.message || "AgentHop could not confirm deletion.";
          }
        }
        ++overviewVersion;
        const original = rows.get(session);
        const copy = rows.get(result.session) ?? {...original, id: result.session, title: original?.title ?? slot.frame.title};
        const existing = panes.find(pane => pane.id === result.session);
        const wasSelected = existing && mobilePane === existing.pane;
        if (existing) removePane(existing);
        selectChat(slot, copy);
        if (wasSelected) showMobilePane(slot.pane);
        if (deleteOriginal && !deletionError) removeDeletedChats([session]);
        if (deletionError) {
          setStatus(slot, `Resumed on ${result.account}. Could not confirm deletion of the original. ${deletionError}`);
        } else {
          setStatus(slot, result.status === "forked_started" ? `Resumed on ${result.account}.`
            : `Opened on ${result.account}. Check whether Continue reached Codex.`);
        }
      } else {
        slot.pending = {account: result.account, deadline: Date.now() + 30000, onReconnect};
        setStatus(slot, `Resume launched with ${result.account}. Waiting for Codex to reconnect.`);
      }
      delete slot.forkRequest;
      refresh();
      if (deletionError) return "originalKept";
      if (result.status === "connected" || result.status === "forked_started") return "connected";
      return result.status === "forked" ? "unconfirmed" : "pending";
    } catch (error) {
      setStatus(slot, error.message);
    } finally {
      slot.resuming = false;
      slot.busy = false;
      render();
    }
  }

  async function refreshUsage(refresh = false) {
    if (loadingUsage || switchingAccount) return;
    const revision = accountRevision;
    loadingUsage = true;
    $("refresh-usage").disabled = true;
    try {
      const data = await request(refresh ? "session-accounts/refresh" : "session-accounts", refresh ? {} : undefined);
      if (revision !== accountRevision) return;
      displayAccounts(data);
      render();
    } catch (error) {
      if (revision === accountRevision) $("usage-status").textContent = error.message;
    } finally {
      $("refresh-usage").disabled = false;
      loadingUsage = false;
    }
  }

  async function switchAccount(id) {
    if (switchingAccount || resumingAll) return;
    switchingAccount = true;
    ++accountRevision;
    $("usage-status").textContent = `Selecting ${id}…`;
    render();
    try {
      const result = await request("session-accounts/select", {account: id});
      $("resume-all-status").textContent = "";
      displayAccounts({accounts: [...accounts.values()].map(account => ({...account, active: account.id === result.account}))});
      $("usage-status").textContent = `Selected ${result.account}.`;
      const draft = panes.find(slot => !slot.id);
      draft?.frame.contentWindow?.postMessage({type: "agenthop-account-changed"}, location.origin);
      try { localStorage.setItem("agenthop.account.changed", JSON.stringify([result.account, Date.now()])); } catch { /* Nora also checks the server. */ }
    } catch (error) {
      $("usage-status").textContent = error.message;
    } finally {
      switchingAccount = false;
      render();
      $("account-menu").querySelector("summary").focus({preventScroll: true});
    }
  }

  async function refresh() {
    if (loading) return;
    loading = true;
    const current = overviewVersion;
    try {
      const data = await request("session-overview");
      if (current !== overviewVersion) return;
      try { noraThread = localStorage.getItem(noraKey) || sessionStorage.getItem(noraKey); } catch { /* Storage is optional. */ }
      const workThreads = data.threads.filter(row => row.id !== noraThread);
      const next = JSON.stringify([workThreads, data.unlinked_terminals, noraThread]);
      if (next === snapshot && !panes.some(pane => pane.pending)) return;
      snapshot = next;
      rows = new Map(workThreads.map(row => [row.id, row]));
      activeRows = workThreads.filter(row => row.state && !isArchived(row) && !row.parent && !row.is_agent &&
        !deleted.has(row.id) && !row.empty_failed_chat && !dismissed.has(row.id));
      unlinkedTerminals = data.unlinked_terminals ?? [];
      titleCounts = new Map();
      for (const row of activeRows) titleCounts.set(row.title, (titleCounts.get(row.title) ?? 0) + 1);
      $("sessions-status").textContent = activeRows.length || unlinkedTerminals.length ? "" : "No active sessions";
      for (const slot of panes) {
        if (!slot.pending) continue;
        const {account, deadline, onReconnect} = slot.pending;
        if (rows.get(slot.id)?.live_profiles.includes(account)) {
          slot.pending = null;
          setStatus(slot, `Codex reconnected with ${account}.`);
          onReconnect?.("connected");
        } else if (Date.now() >= deadline) {
          slot.pending = null;
          setStatus(slot, `Resume terminal launched with ${account}. Codex has not reconnected yet.`);
          onReconnect?.("unconfirmed");
        }
      }
      render();
    } catch (error) {
      snapshot = "";
      $("sessions-status").textContent = error.message;
    } finally {
      loading = false;
      if (current !== overviewVersion) refresh();
    }
  }

  addEventListener("message", event => {
    if (event.origin !== location.origin) return;
    const slot = panes.find(pane => event.source === pane.frame.contentWindow);
    if (event.data?.type !== "agenthop-session") return;
    if (!slot || slot.id === event.data.id) return;
    const row = rows.get(event.data.id);
    if (!slot.id && threadId.test(event.data.id)) {
      const duplicate = panes.find(pane => pane.id === event.data.id);
      if (duplicate) {
        removePane(duplicate);
      }
      open(slot, row ?? {id: event.data.id, title: "New Codex chat"}, {fromFrame: true});
      refresh();
      return;
    }
    if (slot.busy || slot.pending || panes.some(pane => pane.id === event.data.id) || !row ||
        isArchived(row) || row.parent || row.is_agent) {
      slot.frame.contentWindow.location.replace("/agenthop/chat?view=embedded#" + slot.id);
      return;
    }
    open(slot, row, {fromFrame: true});
  });
  $("new-session").addEventListener("click", () => {
    let slot = panes.find(pane => !pane.id && !pane.submitted);
    if (!slot) {
      slot = addPane();
      slot.pane.setAttribute("aria-label", "New Codex chat");
      slot.frame.title = "New Codex chat";
      slot.frame.src = "/agenthop/chat?view=embedded#new";
      slot.frame.hidden = false;
      render();
    }
    if (mobile.matches) showMobilePane(slot.pane);
    else slot.pane.scrollIntoView({block: "nearest"});
    slot.frame.focus({preventScroll: true});
  });
  $("mobile-session-back").addEventListener("click", () => {
    const selected = panes.find(slot => slot.pane === mobilePane);
    const terminal = [...terminalPanes].find(([, pane]) => pane === mobilePane);
    const key = selected ? selected.id || selected.draftKey : terminal && `terminal-${terminal[0]}`;
    showMobilePane(null);
    [...$("mobile-session-list").querySelectorAll("button")].find(button => button.dataset.sessionKey === key)?.focus();
  });
  $("mobile-chat-actions").addEventListener("click", () => setMobileActions(!board.hasAttribute("data-mobile-actions")));
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !mobile.matches || !board.hasAttribute("data-mobile-actions")) return;
    setMobileActions(false);
    $("mobile-chat-actions").focus();
  });
  $("refresh-usage").addEventListener("click", () => refreshUsage(true));
  addEventListener("storage", event => {
    if (event.key === noraKey) refresh();
  });
  $("resume-all").addEventListener("click", resumeAll);
  desktopButton.addEventListener("click", () => updateDesktop(desktopHidden ? "restore" : "hide"));
  if (/^#sessions?=/.test(location.hash)) history.replaceState(null, "", location.pathname + location.search);
  refresh();
  refreshUsage();
  updateDesktop();
  refreshResources();
  setInterval(() => { if (!document.hidden) refresh(); }, 10000);
  addEventListener("focus", () => { if (!document.hidden) refresh(); });
  document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  setInterval(() => { if (!document.hidden) refreshUsage(); }, 30000);
  setInterval(() => { if (!document.hidden) updateDesktop(); }, 10000);
})();
