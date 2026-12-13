# Codex session visibility across account switches

The private AgentHop chat can show saved conversations and monitor reachable
Codex sessions from multiple profiles at the same time. Select a profile to
choose the credentials for new chats or a deliberate shared-session resume.
Find an existing conversation by title, folder, thread ID, or known profile.

## What happened on this laptop

The active-profile marker selected `account-10`. Nine named profiles still had
file-based Codex credentials. AgentHop talks to Codex through local processes
and Unix sockets. The private dashboard uses Tailscale identity to authorize
access. This is separate from the Codex credentials used to run a turn. Neither
the selection marker nor a Codex sign-in is a complete inventory of local history.

The session-control tool originally treated a list request without a search
term as open-only. A conversation that stopped running dropped out of those
results immediately. Both the chat roster and the desktop backend also
depended on `~/.codex/state_5.sqlite` for saved history. The desktop backend
applied a 100-row limit to that index before filtering. The chat treated embedded
terminals using profile-local SQLite as absent. These paths made visibility
depend on how a session was launched and whether it was still open.

The shared index already contained 128 top-level records also found in
`account-08`'s own index. Their metadata survived the switch. AgentHop now
exposes those profile matches directly. Two other records, created in early
November, have lost their source rollout files. Searches of the local state,
project and backup locations and existing backup manifests found no exact
copies. The shared history projection contained no turns or items for either
record. The records remain visible with a missing-history message. Their
absence predates this repair, and the available evidence does not establish a
connection to the recent switch.

## How discovery and routing work

- AgentHop reads the shared `state_5.sqlite` and the same database under each
  local Codex profile. It matches records by thread ID, takes shared metadata
  when both indexes record a thread, and retains profile matches for search.
  The shared history remains discoverable when the default login was removed.
  An unreadable index is logged while healthy indexes still contribute results.
- The chat combines saved records with all pages of loaded threads from
  reachable local Codex daemons and observed terminal-owned rollouts. Chats
  are ordered by creation time, newest first across all profiles and states.
  The session-control tool includes saved results by
  default and supports `open_only: true` for live work. Tool results include
  a total and show up to 40 matches per request.
- Chat reads prefer the running session's daemon. If the daemon cannot provide
  history, AgentHop can display persisted user and assistant messages directly
  from a matching local rollout without logging in, starting a daemon, or
  writing session data. The composer is disabled in this view. A private
  session can accept input through AgentHop once its owning daemon exposes it.
  When an existing owner cannot be identified safely, input requires opening
  the session in Codex first.
- A plain account selection in the updated backend changes the `.active`
  marker. It does not merge indexes or replace session directories. The
  existing explicit sync, command generation and CLI resume operations still
  prepare shared Codex state. No sync, profile change, login, or resume was
  performed against the live Codex stores during this repair.

## Verification and deployment

The private `agenthop-tailnet.service` was reloaded from this checkout. Over
its authenticated HTTPS route, AgentHop listed 264 conversations during the
check. Conversation details opened for 262 records, including live or terminal
sessions from `account-05`, `account-06`, `account-08`, and `account-10`.
The other two returned the missing-history message. A mobile Chromium check
found 129 results for `account-08` and opened one conversation's history.
A direct request without Tailscale identity returned HTTP 403.

Tests exercised changing the selected account in isolated fixtures, reading and
paging private history, ignoring a corrupt index when a healthy one exists,
and refusing a rollout link that resolves to a different conversation. The
separately installed npm desktop tray build was not replaced. This deployment
updates the private dashboard and chat served from the checkout.
