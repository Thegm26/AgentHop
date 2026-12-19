# AgentHop

<img src="frontend/public/assets/agenthop-mascot.png" alt="AgentHop mascot" width="160" />

**A local, tray-first way to switch AI coding CLI profiles without leaving resumable work behind.**

AgentHop is an independent, unofficial project and is not affiliated with,
endorsed by, or supported by OpenAI. Its first adapter supports Codex; the
application is designed so other providers can be added without putting their
credentials or storage conventions into the core.

## What it does

AgentHop separates two things that are easy to accidentally conflate:

- Per-profile homes keep credentials and profile configuration isolated.
- Shared provider state preserves the rollouts and indexes needed to resume
  work after switching profiles.

The Linux desktop experience lives in the system tray. Choose an enabled profile
to make it active, then open the dashboard only when you need onboarding,
details, or a copyable command for a new or resumed session. AgentHop does not
run Codex commands in the browser, and the browser never receives credentials.

## Install with npm

AgentHop is published as a Linux npm package. Install it globally, then launch
the tray application:

```bash
npm install -g @thegm26/agenthop
agenthop
```

`npx @thegm26/agenthop` also works for a temporary install. The first launch creates an
isolated Python runtime under `$XDG_CACHE_HOME/agenthop` (or `~/.cache/agenthop`). It needs Python 3.11+ with venv support,
Node.js 18.19+, the Codex CLI on `PATH`, and these Linux desktop libraries:
GTK 3, WebKit2GTK 4.1, and Ayatana AppIndicator3. On Ubuntu 24.04:

```bash
sudo apt install python3-venv python3-gi gir1.2-gtk-3.0 gir1.2-webkit2-4.1 gir1.2-ayatanaappindicator3-0.1
```

The dashboard stays local and opens from the AgentHop system-tray icon. A
second `agenthop` invocation opens the existing dashboard.

## Quickstart from source

Requirements: Python 3.11+, Node.js 18.19+ (Node 20+ recommended), npm, and a
Codex CLI installation available on `PATH`. Each profile must be authenticated
through Codex's supported login flow. On Linux desktop mode also requires GTK 3,
WebKit2GTK 4.1, and Ayatana AppIndicator3 from your distribution.

From a fresh checkout:

```bash
python3 -m venv .venv
.venv/bin/pip install -e '.[dev]'
npm --prefix frontend ci
./scripts/desktop.sh
```

The launcher builds the frontend when necessary, starts a loopback-only backend,
and remains in the system tray without opening a dashboard window. Starting it
again opens the existing dashboard rather than another backend.

To add a desktop-menu entry (this is never installed automatically):

```bash
./scripts/install-desktop-launcher.sh
```

The installed `.desktop` launcher invokes `scripts/desktop.sh`. If you already
have built frontend assets, `.venv/bin/agenthop desktop` is an alternative
launcher.

### Voice dictation in Masterview

Select **Record** in a chat composer, allow microphone access, then select
**Stop recording**. A recording can run for up to 90 seconds. Masterview adds
the transcript to your draft so you can edit it before sending.

On the host running the private Masterview service, install FFmpeg and run
these commands from the AgentHop checkout as the service user:

```bash
.venv/bin/pip install -e '.[voice]'
.venv/bin/python -c 'from faster_whisper.utils import download_model; download_model("base")'
systemctl --user restart agenthop-tailnet.service
```

Recordings travel to the AgentHop host over the private HTTPS connection.
Transcription runs on the host. AgentHop does not save the audio file.

For English calls, you can use Parakeet TDT v2 for local transcription.
Install `.[parakeet]`, extract the int8 model, and set
`AGENTHOP_ASR_MODEL_DIR` to the directory containing the encoder, decoder,
joiner, and `tokens.txt` before restarting the transcription service.
[Parakeet int8 model files](https://huggingface.co/csukuangfj/sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8)

For Nora's neural reply voice, install `.[natural-voice]` in the same
environment. Download `kokoro-v1.0.int8.onnx` and `voices-v1.0.bin` into one
directory, set `AGENTHOP_TTS_MODEL_DIR` to that directory for the service
handling `/chat/api/speak`, and restart it. Reply audio is generated on the host.
[Kokoro model files](https://github.com/thewh1teagle/kokoro-onnx/releases/tag/model-files-v1.0)

## Onboard a Codex profile

Open the dashboard from the tray and select **Add account**. Enter a profile
name, copy the displayed command into a terminal, finish the Codex sign-in, then
return to AgentHop and refresh usage. The normal `~/.codex` home is discovered
as `default`; named profile homes are discovered under `~/.codex-profiles`.

For manual setup, create one directory per identity and use the Codex login
flow—do not copy another profile's `auth.json`:

```bash
mkdir -p "$HOME/.codex-profiles/account-01"
chmod 700 "$HOME/.codex-profiles/account-01"
env CODEX_HOME="$HOME/.codex-profiles/account-01" \
  codex -c 'cli_auth_credentials_store="file"' login --device-auth
```

See the official [Codex authentication guide](https://developers.openai.com/codex/auth)
for other supported credential-store and sign-in options.

If a saved profile is disconnected or its token is revoked, use **Reconnect**
on that profile. AgentHop gives you a profile-scoped `codex login` command; it
does not delete or recreate the profile, so its configuration and shared session
state remain in place. A `Codex app-server timed out` status is a transient
usage check failure: use **Retry refresh** rather than removing the profile.

## Continuity and safety

Before first migration, back up your Codex homes and stop running Codex
processes. Resume discovery depends on both rollout files and Codex's SQLite
thread index; moving files alone can make older conversations appear missing.
AgentHop migrates unique state, reconciles known index paths, and preserves
different same-path files with an `.agenthop-conflict-<hash>` suffix instead of
overwriting them. Inspect conflicts before removing anything.

AgentHop is a local profile and continuity manager. It does not create accounts,
pool subscriptions, bypass limits, or decide whether an account setup complies
with a provider's terms. Use only accounts you are authorized to use. Keep the
service on loopback and never commit profile homes, tokens, `auth.json`, local
databases, or session rollouts. For OpenAI services, review the
[Terms of Use](https://openai.com/policies/terms-of-use/).

## Development

Run the complete local development stack:

```bash
.venv/bin/python -m pip install -e '.[dev]'
npm --prefix frontend ci
PYTHON=.venv/bin/python make dev
```

This starts the API on port 8000 and Vite on port 8080. For individual checks:

```bash
.venv/bin/python -m pytest tests/backend
npm --prefix frontend run typecheck
npm --prefix frontend run lint
npm --prefix frontend test
npm --prefix frontend run build
```

`.venv/bin/agenthop` starts the standalone loopback API on port 8765. The interactive API
reference is available at `/docs`; use Vite's port-8000 proxy when developing the
frontend.

## Manual account switching

```bash
agenthop sync
agenthop switch account-02
codex-auto resume SESSION_ID
agenthop switch account-02 --resume SESSION_ID
```

Plain switching sets the account for future launches. Session discovery reads
the shared index and existing profile indexes directly. Use `agenthop sync` to
prepare shared files and indexes when setting up a profile.

Exit the current Codex terminal before resuming the same session with another
account. Use `--resume SESSION_ID` to prepare the shared state and reopen a
specific thread in one command using Codex's normal permission settings.

See [session visibility across account switches](docs/session-visibility.md)
for how the private chat discovers, reads, and routes conversations.

`agenthop sync` also merges existing profile instructions into
`~/.codex/AGENTS.md` and links each profile to that file. Edit the shared file to
update the instructions for all accounts. Repository instructions are scoped to
their projects.

`codex-auto` runs Codex directly with full filesystem permissions and approvals
disabled. It honors an explicit `CODEX_HOME`, otherwise reads the manually selected
profile and defaults to `~/.codex` when no selected profile exists. It uses the
shared Codex SQLite directory by default and works without the AgentHop runtime.
Shell functions from older installs can delegate directly with `command codex-auto "$@"`.

## Publishing a release

The package tarball builds the dashboard before publishing and contains the
Python backend, desktop launcher, and built frontend. Before publishing, run:

```bash
npm run test:package
npm pack --dry-run
npm publish --access public
```

Publishing requires an authenticated npm account with permission to publish to
the `@thegm26` scope. npm will run `prepack` automatically during `npm publish`.

## Further reading

- [Architecture](docs/ARCHITECTURE.md) — component, storage, and migration design.
- [Provider adapters](docs/PROVIDER_ADAPTERS.md) — adapter contract and boundaries.
- [Security](docs/SECURITY.md) and [vulnerability reporting](SECURITY.md).
- [Contributing](CONTRIBUTING.md).

## License

[MIT](LICENSE)
