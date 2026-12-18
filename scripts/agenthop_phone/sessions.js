(() => {
  const $ = id => document.getElementById(id);
  const threadId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
  const statuses = {running: "Running", waiting: "Waiting", open: "Open", error: "Error"};
  const panes = [];
  const board = $("session-workspace").closest("main");
  const mobile = matchMedia("(max-width: 44rem)");
  let mobilePane = null;
  let mobileListSignature = "";
  const deleted = new Set();
  const dismissKey = "agenthop.dismissed-unsaved-chats";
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
    const slot = {id: "", pane, frame: pane.querySelector("iframe"), resume: pane.querySelector(".switch-session"),
      remove: pane.querySelector(".delete-session"),
      status: pane.querySelector(".switch-status"), busy: false, pending: null};
    slot.resume.addEventListener("click", () => resume(slot));
    slot.remove.addEventListener("click", () => deleteChat(slot));
    $("session-workspace").append(pane);
    panes.push(slot);
    return slot;
  }
  let rows = new Map();
  let activeRows = [];
  let unlinkedTerminals = [];
  const terminalPanes = new Map();
  let titleCounts = new Map();
  let accounts = new Map();
  let selectedAccount;
  let loading = false;
  let loadingUsage = false;
  let switchingAccount = false;
  let accountRevision = 0;
  let accountListSignature = "";
  let snapshot = "";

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

  function accountLine(account) {
    return `${account.id} · ${account.status === "blocked" ? "Limit reached · " : ""}${limits(account)}`;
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
    const signature = JSON.stringify([options, switchingAccount]);
    if (signature === accountListSignature) return;
    accountListSignature = signature;
    const focused = document.activeElement?.dataset.account;
    list.replaceChildren(...options.map(account => {
      const item = element("li");
      const description = element("div");
      const details = [account.duplicate ? "Duplicate account" : !account.authenticated ? "Sign-in required" : limits(account)];
      if (account.recommended) details.push("Suggested profile");
      if (account.status === "blocked") {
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
        button.disabled = switchingAccount;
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
    slot.status.hidden = !message || slot.inlineResume;
    if (slot.inlineResume) sendResumeStatus(slot);
  }

  function sendResumeStatus(slot) {
    slot.frame.contentWindow?.postMessage({type: "agenthop-resume-status", id: slot.id,
      message: slot.status.textContent, busy: Boolean(slot.busy || slot.pending)}, location.origin);
  }

  function selectChat(slot, row, {fromFrame = false} = {}) {
    if (!row || !threadId.test(row.id) || slot.id === row.id) return;
    slot.id = row.id;
    slot.inlineResume = false;
    slot.pane.setAttribute("aria-label", sessionLabel(row));
    slot.frame.title = sessionLabel(row);
    setStatus(slot, "");
    if (!fromFrame) {
      const url = "/agenthop/chat?view=embedded#" + row.id;
      if (slot.frame.hidden) slot.frame.src = url;
      else slot.frame.contentWindow.location.replace(url);
    }
    slot.frame.hidden = false;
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
    $("mobile-chat-actions").hidden = !panes.some(slot => slot.pane === pane && slot.id);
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
      const terminal = unlinkedTerminals.find(item => item.last_requested_thread === slot.id);
      return {id: slot.id || "draft", pane: slot.pane, title: row ? sessionLabel(row) : slot.frame.title,
        state: slot.id ? row?.state || "saved" : "draft",
        account: row?.live_profiles?.join(", ") || terminal?.profile || row?.profiles?.join(", ")};
    });
    for (const terminal of unlinkedTerminals) {
      if (!terminalPanes.has(terminal.pid)) continue;
      entries.push({id: `terminal-${terminal.pid}`, pane: terminalPanes.get(terminal.pid),
        title: "Local Codex terminal",
        state: "open", account: terminal.profile});
    }
    const signature = JSON.stringify(entries.map(({id, title, state, account}) => [id, title, state, account]));
    if (signature === mobileListSignature) return;
    mobileListSignature = signature;
    const focused = document.activeElement?.dataset.sessionKey;
    list.replaceChildren(...entries.map(entry => {
      const item = element("li");
      const button = element("button", "", "mobile-session-item");
      button.type = "button";
      button.dataset.sessionKey = entry.id;
      const title = element("span", entry.title, "mobile-session-title");
      if (entry.account) title.append(element("small", entry.account));
      const status = statuses[entry.state] ?? (entry.state === "draft" ? "Draft" : "Saved");
      button.append(title, element("span", status, `mobile-session-status session-${entry.state}`));
      button.addEventListener("click", () => showMobilePane(entry.pane));
      item.append(button);
      return item;
    }));
    if (focused) [...list.querySelectorAll("button")].find(button => button.dataset.sessionKey === focused)?.focus({preventScroll: true});
  }

  function render() {
    renderAccounts();
    for (const slot of [...panes]) {
      if (rows.get(slot.id)?.empty_failed_chat) removePane(slot);
    }
    const replacements = new Map(activeRows.filter(row => row.forked_from && row.forked_from !== linkedId &&
      rows.has(row.forked_from) && !rows.get(row.forked_from).state).map(row => [row.forked_from, row]));
    for (const slot of [...panes]) {
      const replacement = replacements.get(slot.id);
      if (!replacement || slot.busy || slot.pending) continue;
      const existing = panes.find(pane => pane.id === replacement.id);
      if (existing) {
        if (mobilePane === slot.pane) showMobilePane(existing.pane);
        slot.pane.remove();
        panes.splice(panes.indexOf(slot), 1);
      } else {
        selectChat(slot, replacement);
      }
    }
    const used = new Set(panes.map(pane => pane.id));
    const restored = [...new Set([...savedOrder, linkedId, ...unlinkedTerminals.map(item => item.last_requested_thread)])]
      .map(id => replacements.get(id) ?? rows.get(id))
      .filter(row => row && !row.archived && !row.parent && !row.is_agent && !row.empty_failed_chat && !dismissed.has(row.id));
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
      pane.append(element("h2", "Local Codex terminal"), element("p", terminal.profile, "session-note"),
        element("p", "No live chat detected for this terminal.", "session-note"));
      terminalPanes.set(terminal.pid, pane);
      $("session-workspace").append(pane);
    }
    $("session-workspace").classList.toggle("four-panes", panes.length + terminalPanes.size === 4);
    const relevantAccounts = new Set([selectedAccount?.id, ...activeRows.flatMap(row => row.live_profiles),
      ...unlinkedTerminals.map(terminal => terminal.profile)]);
    $("account-list").replaceChildren(...[...relevantAccounts].filter(id => accounts.has(id)).map(id => {
      const account = accounts.get(id);
      return element("li", (account.active ? "Selected: " : "") + accountLine(account));
    }));
    for (const slot of panes) {
      const current = rows.get(slot.id);
      const stateLabel = slot.pane.querySelector(".pane-state");
      stateLabel.hidden = !current || Boolean(current.state);
      stateLabel.textContent = unlinkedTerminals.some(terminal => terminal.last_requested_thread === slot.id)
        ? "Saved · last requested in terminal" : "Saved";
      slot.resume.hidden = !slot.id || Boolean(current?.ephemeral);
      slot.resume.textContent = selectedAccount ? `Resume on ${selectedAccount.id}` : "Resume";
      slot.resume.setAttribute("aria-label", `${slot.resume.textContent}: ${current ? sessionLabel(current) : slot.frame.title}`);
      slot.resume.disabled = slot.busy || switchingAccount || Boolean(slot.pending) || !slot.id;
      slot.remove.hidden = !slot.id;
      slot.remove.textContent = current?.ephemeral ? "Dismiss" : "Delete chat";
      slot.remove.disabled = slot.resume.disabled || ["running", "waiting"].includes(current?.state);
      slot.remove.title = current?.ephemeral ? "Hide this unsaved chat from the board" :
        slot.remove.disabled && current?.state ? "Delete is available after the current turn ends" : "Permanently delete this chat";
      slot.resume.title = "Resume this session with the selected AgentHop account and send continue";
      const agents = [...rows.values()].filter(child => child.parent === slot.id && child.is_agent &&
        ["running", "waiting", "error"].includes(child.state));
      const label = slot.pane.querySelector(".pane-subagents");
      label.hidden = !agents.length;
      label.textContent = `${agents.length === 1 ? "Subagent" : "Subagents"}: ` + agents.map(child => {
        const details = [child.role, statuses[child.state]].filter(Boolean).join(" · ");
        return details ? `${child.title} (${details})` : child.title;
      }).join(", ");
    }
    renderMobileList();
    $("mobile-chat-actions").hidden = !panes.some(slot => slot.pane === mobilePane && slot.id);
  }

  async function request(path, body, base = "/agenthop/api/") {
    const options = body === undefined ? {} : {method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body)};
    const response = await fetch(base + path, {...options, cache: "no-store"});
    const data = await response.json();
    if (!response.ok) {
      const error = new Error(data.detail || "AgentHop is unavailable.");
      error.deleted = data.deleted;
      throw error;
    }
    return data;
  }

  function removePane(slot) {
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
    slot.busy = true;
    setStatus(slot, "Checking for forks…");
    render();
    try {
      const base = "/agenthop/chat/api/threads/";
      const path = `${id}/delete`;
      const {forks} = await request(path, undefined, base);
      const related = forks.length ? "\n\nAlso delete these forks:\n" +
        forks.map(fork => `• ${fork.title} (${fork.id.slice(-8)})`).join("\n") : "";
      if (!window.confirm(`Permanently delete “${slot.frame.title}” and its spawned sessions?${related}\n\nThis cannot be undone.`)) {
        setStatus(slot, "");
        return;
      }
      setStatus(slot, "Deleting chat…");
      const result = await request(path, {confirm: id, forks: forks.map(fork => fork.id)}, base);
      removeDeletedChats(result.deleted);
      $("new-session").focus();
      refresh();
    } catch (error) {
      if (error.deleted?.length) removeDeletedChats(error.deleted);
      setStatus(slot, error.message);
      refresh();
    } finally {
      slot.busy = false;
      render();
    }
  }

  async function resume(slot, inline = false) {
    if (slot.busy || switchingAccount || slot.pending || !slot.id) {
      if (inline) slot.frame.contentWindow?.postMessage({type: "agenthop-resume-status", id: slot.id, busy: false,
        message: slot.status.textContent || "Wait for the account change to finish, then try again."}, location.origin);
      return;
    }
    slot.inlineResume = inline;
    slot.busy = true;
    setStatus(slot, "Checking the selected AgentHop account…");
    render();
    try {
      const data = await request("session-accounts");
      displayAccounts(data);
      const account = data.accounts.find(item => item.active && item.authenticated);
      if (!account) throw new Error("Select a signed-in Codex account in AgentHop first.");
      setStatus(slot, `Resuming with ${account.id}…`);
      const result = await request("session-resume", {session: slot.id, account: account.id});
      if (result.status === "connected") {
        setStatus(slot, `Already open on ${result.account}.`);
      } else {
        slot.pending = {account: result.account, deadline: Date.now() + 30000};
        setStatus(slot, `Resume launched with ${result.account}. Waiting for Codex to reconnect.`);
      }
      refresh();
    } catch (error) {
      setStatus(slot, error.message);
    } finally {
      slot.busy = false;
      if (slot.inlineResume) sendResumeStatus(slot);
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
    if (switchingAccount) return;
    switchingAccount = true;
    ++accountRevision;
    $("usage-status").textContent = `Selecting ${id}…`;
    render();
    try {
      const result = await request("session-accounts/select", {account: id});
      displayAccounts({accounts: [...accounts.values()].map(account => ({...account, active: account.id === result.account}))});
      $("usage-status").textContent = `Selected ${result.account}.`;
      const draft = panes.find(slot => !slot.id);
      draft?.frame.contentWindow?.postMessage({type: "agenthop-account-changed"}, location.origin);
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
    try {
      const data = await request("session-overview");
      const next = JSON.stringify([data.threads, data.unlinked_terminals]);
      if (next === snapshot && !panes.some(pane => pane.pending)) return;
      snapshot = next;
      rows = new Map(data.threads.map(row => [row.id, row]));
      activeRows = data.threads.filter(row => row.state && !row.parent && !row.is_agent &&
        !deleted.has(row.id) && !row.empty_failed_chat && !dismissed.has(row.id));
      unlinkedTerminals = data.unlinked_terminals ?? [];
      titleCounts = new Map();
      for (const row of activeRows) titleCounts.set(row.title, (titleCounts.get(row.title) ?? 0) + 1);
      $("sessions-status").textContent = activeRows.length || unlinkedTerminals.length ? "" : "No active sessions";
      for (const slot of panes) {
        if (!slot.pending) continue;
        const {account, deadline} = slot.pending;
        if (rows.get(slot.id)?.live_profiles.includes(account)) {
          slot.pending = null;
          setStatus(slot, `Codex reconnected with ${account}.`);
        } else if (Date.now() >= deadline) {
          slot.pending = null;
          setStatus(slot, `Resume terminal launched with ${account}. Codex has not reconnected yet.`);
        }
      }
      render();
    } catch (error) {
      snapshot = "";
      $("sessions-status").textContent = error.message;
    } finally {
      loading = false;
    }
  }

  addEventListener("message", event => {
    if (event.origin !== location.origin) return;
    const slot = panes.find(pane => event.source === pane.frame.contentWindow);
    if (event.data?.type === "agenthop-resume" && slot?.id && slot.id === event.data.id) {
      resume(slot, true);
      return;
    }
    if (event.data?.type !== "agenthop-session") return;
    if (!slot || slot.id === event.data.id) return;
    const row = rows.get(event.data.id);
    if (!slot.id && threadId.test(event.data.id)) {
      const duplicate = panes.find(pane => pane.id === event.data.id);
      if (duplicate) {
        duplicate.pane.remove();
        panes.splice(panes.indexOf(duplicate), 1);
      }
      open(slot, row ?? {id: event.data.id, title: "New Codex chat"}, {fromFrame: true});
      refresh();
      return;
    }
    if (slot.busy || slot.pending || panes.some(pane => pane.id === event.data.id) || !row || row.parent || row.is_agent) {
      slot.frame.contentWindow.location.replace("/agenthop/chat?view=embedded#" + slot.id);
      return;
    }
    open(slot, row, {fromFrame: true});
  });
  $("new-session").addEventListener("click", () => {
    let slot = panes.find(pane => !pane.id);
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
    const key = selected ? selected.id || "draft" : terminal && `terminal-${terminal[0]}`;
    showMobilePane(null);
    [...$("mobile-session-list").querySelectorAll("button")].find(button => button.dataset.sessionKey === key)?.focus();
  });
  $("mobile-chat-actions").addEventListener("click", () => setMobileActions(!board.hasAttribute("data-mobile-actions")));
  board.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !mobile.matches || !board.hasAttribute("data-mobile-actions")) return;
    setMobileActions(false);
    $("mobile-chat-actions").focus();
  });
  $("refresh-usage").addEventListener("click", () => refreshUsage(true));
  if (/^#sessions?=/.test(location.hash)) history.replaceState(null, "", location.pathname + location.search);
  refresh();
  refreshUsage();
  setInterval(() => { if (!document.hidden) refresh(); }, 10000);
  setInterval(() => { if (!document.hidden) refreshUsage(); }, 30000);
})();
