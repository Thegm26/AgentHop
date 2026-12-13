const $ = id => document.getElementById(id);
let active;
let session;
let revision;
let busy = false;

async function api(path, body) {
  const options = body === undefined ? {} : {
    method: "POST", headers: {"Content-Type": "application/json"}, body: JSON.stringify(body),
  };
  const response = await fetch("/agenthop" + path, options);
  if (response.status === 401) {
    $("unlock").hidden = false;
    $("account-controls").hidden = true;
    const error = new Error("Unlock Mail Desk to manage Codex accounts.");
    error.locked = true;
    throw error;
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof data.detail === "string" ? data.detail : "AgentHop is unavailable.");
  return data;
}

function buttons() {
  $("profile").disabled = busy || !$("profile").options.length;
  $("select").disabled = busy || !$("profile").value || $("profile").value === active;
  $("refresh").disabled = busy;
  $("resume").disabled = busy || !session || !active || $("profile").value !== active;
}

function display(state, terminal) {
  $("unlock").hidden = true;
  $("account-controls").hidden = false;
  const profiles = state.accounts.filter(account => account.authenticated && !account.duplicate && account.provider === "codex");
  const selected = profiles.find(account => account.active);
  active = selected?.id;
  session = terminal.session;
  revision = terminal.revision;
  $("profile").replaceChildren(...profiles.map(account => {
    const used = account.usage?.fiveHourUsed;
    return new Option(used == null ? account.id : account.id + " · " + (100 - used) + "% (5h)", account.id);
  }));
  $("profile").value = active || profiles[0]?.id || "";
  $("active").textContent = active || "Unavailable";
  for (const [id, key] of [["five", "fiveHourUsed"], ["weekly", "weeklyUsed"]]) {
    const used = selected?.usage?.[key];
    $(id).textContent = used == null ? "Refresh to check" : (100 - used) + "%";
  }
  $("session").textContent = session || "No verifiable session in tmux 0.";
}

async function load(refresh = false) {
  const [state, terminal] = await Promise.all([
    refresh ? api("/api/refresh", {}) : api("/api/state"), api("/api/terminal"),
  ]);
  display(state, terminal);
}

async function run(message, operation) {
  if (busy) return;
  busy = true;
  buttons();
  $("status").textContent = message;
  try { $("status").textContent = await operation() || ""; }
  catch (error) { $("status").textContent = error.locked ? "" : error.message; }
  finally { busy = false; buttons(); }
}

$("profile").addEventListener("change", buttons);
$("refresh").addEventListener("click", () => run("Checking usage…", () => load(true)));
$("terminal-details").addEventListener("toggle", async event => {
  if (!event.currentTarget.open) return;
  const status = $("terminal-status");
  status.textContent = "Checking open terminals…";
  try {
    const {terminals} = await api("/api/terminals");
    $("terminals").replaceChildren(...terminals.map(terminal => {
      const item = document.createElement("li");
      const label = document.createElement("strong");
      label.textContent = `${terminal.pane || terminal.tty} · PID ${terminal.pid}`;
      const directory = document.createElement("div");
      directory.textContent = terminal.cwd || "Directory unavailable";
      item.append(label, directory);
      if (terminal.attach) {
        const command = document.createElement("code");
        command.textContent = terminal.attach;
        item.append(command);
      }
      return item;
    }));
    status.textContent = terminals.length ? "" : "No open terminals.";
  } catch (error) {
    status.textContent = error.locked ? "" : error.message;
  }
});
$("selection").addEventListener("submit", event => {
  event.preventDefault();
  const profile = $("profile").value;
  run("Selecting profile…", async () => {
    await api("/api/providers/codex/accounts/" + encodeURIComponent(profile) + "/activate", {});
    await load();
    return "Profile selected.";
  });
});
$("resume").addEventListener("click", () => {
  if (!session || !active || !window.confirm("Interrupt this terminal and resume the same session with " + active + "?")) return;
  const request = {session, revision, account: active};
  run("Resuming the laptop session…", async () => {
    await api("/api/terminal/resume", request);
    session = undefined;
    revision = undefined;
    return "Resume started. Codex will receive “continue”.";
  });
});
run("Checking AgentHop…", load);
