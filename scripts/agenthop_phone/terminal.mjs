import { Terminal } from './xterm.mjs';
import { FitAddon } from './addon-fit.mjs';

const surface = document.getElementById('terminal');
const status = document.getElementById('status');
const unlock = document.getElementById('unlock');
const reconnect = document.getElementById('reconnect');
const keys = [...document.querySelectorAll('[data-key]')];
const input = {escape: '\x1b', tab: '\t', up: '\x1b[A', down: '\x1b[B', interrupt: '\x03'};
const terminal = new Terminal({
  fontFamily: 'ui-monospace, monospace', fontSize: 13, cursorBlink: true, scrollback: 1000,
  theme: {background: '#080d11', foreground: '#eef4f7', cursor: '#a9e3d5'},
});
const fit = new FitAddon();
const encoder = new TextEncoder();
let socket;
let generation = 0;
terminal.loadAddon(fit);
terminal.open(surface);

function sendSize() {
  if (socket?.readyState === WebSocket.OPEN) socket.send(JSON.stringify([terminal.cols, terminal.rows]));
}

function sendInput(text) {
  if (socket?.readyState !== WebSocket.OPEN) return;
  const data = encoder.encode(text);
  for (let start = 0; start < data.length; start += 32768) socket.send(data.subarray(start, start + 32768));
}

function setConnected(connected) {
  terminal.options.disableStdin = !connected;
  keys.forEach(button => { button.disabled = !connected; });
}

async function connect() {
  const attempt = ++generation;
  setConnected(false);
  reconnect.disabled = true;
  unlock.hidden = true;
  status.textContent = 'Connecting…';
  try {
    const auth = await fetch('/agenthop/codex/session', {cache: 'no-store'});
    if (attempt !== generation) return;
    if (auth.status === 401) {
      unlock.hidden = false;
      status.textContent = 'Sign in to Mail Desk again, then reconnect.';
      reconnect.disabled = false;
      return;
    }
    if (!auth.ok) throw new Error('Access unavailable. Check Tailscale and reconnect.');
    const url = new URL('/agenthop/codex/socket', location.href);
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
    socket = new WebSocket(url);
    socket.binaryType = 'arraybuffer';
    socket.addEventListener('open', () => {
      terminal.reset();
      fit.fit();
      sendSize();
      setConnected(true);
      status.textContent = 'Connected to codex-remote';
    });
    socket.addEventListener('message', event => terminal.write(new Uint8Array(event.data)));
    socket.addEventListener('close', event => {
      if (attempt !== generation) return;
      setConnected(false);
      unlock.hidden = event.code !== 1008;
      status.textContent = event.code === 1008 ? 'Sign in to Mail Desk again, then reconnect.' : 'Disconnected. Reconnect to reopen Codex.';
      reconnect.disabled = false;
    });
  } catch (error) {
    if (attempt !== generation) return;
    status.textContent = error.message;
    reconnect.disabled = false;
  }
}

keys.forEach(button => button.addEventListener('click', () => sendInput(input[button.dataset.key])));
terminal.onData(sendInput);
terminal.onResize(sendSize);
new ResizeObserver(() => fit.fit()).observe(surface);
reconnect.addEventListener('click', connect);
window.addEventListener('pagehide', () => {
  ++generation;
  socket?.close();
});
window.addEventListener('pageshow', event => { if (event.persisted) connect(); });
connect();
