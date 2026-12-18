const page = document.getElementById('page');
const log = document.getElementById('log');
const door = document.getElementById('door');
const note = document.getElementById('note');
const go = document.getElementById('go');
const statusLine = document.getElementById('status');
const form = document.getElementById('form');
const input = document.getElementById('text');
const action = document.getElementById('action');
const sendButton = document.getElementById('send');
const online = document.getElementById('online');
const typing = document.createElement('p');
const cue = [document.createElement('b'), document.createElement('i')];

typing.className = 'typing';
typing.dir = 'ltr';
typing.setAttribute('aria-hidden', 'true');
cue[0].className = 'them';
cue[0].textContent = 'Stranger:';
cue[1].className = 'caret';

const TITLE = document.title;
const LABELS = { idle: 'Start', waiting: 'Stop', chatting: 'Next', ended: 'New chat' };
const SOCKET_URL = `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`;

const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
  b.toString(16).padStart(2, '0'),
).join('');
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const regions = new Intl.DisplayNames(['en'], { type: 'region' });

let ws = null;
let ready = false;
let banned = false;
let everReady = false;
let retries = 0;
let retryTimer = 0;
let heard = 0;

let state = 'idle';
let seen = 0;
let count = 0;
let gate = 0;
let pending = [];

let peerAway = false;
let peerTyping = false;
let typingTimer = 0;
let typingWait = 0;
let typedAt = 0;
let armed = false;
let armTimer = 0;
let unread = 0;
let hold = 0;
let touchX = 0;
let touchY = 0;

function statusText() {
  if (banned || state === 'idle' || state === 'ended') return '';
  if (!ready) return everReady ? 'Reconnecting...' : 'Connecting...';
  if (state === 'waiting') return 'Looking for a stranger...';
  if (state === 'chatting' && peerAway) return 'Stranger lost connection...';
  return '';
}

function atEnd() {
  return log.scrollHeight - log.scrollTop - log.clientHeight < 60;
}

function render() {
  const chatting = state === 'chatting';
  const looking = state === 'waiting';
  const front = !log.firstChild;
  door.hidden = !front;
  log.hidden = front;
  note.textContent = looking ? statusText() : 'Talk to a stranger.';
  go.textContent = looking ? 'Stop' : 'Start';
  go.className = looking ? '' : 'go';
  input.disabled = !chatting;
  sendButton.disabled = !chatting;
  action.disabled = front || banned;
  action.textContent = front ? 'Next' : armed ? 'Really?' : LABELS[state];
  action.className = action.disabled ? '' : armed ? 'sure' : chatting || looking ? '' : 'go';
  const text = front ? '' : statusText();
  const typed = chatting && peerTyping && !text;
  const add = typed && !typing.isConnected;
  const stick = (add || statusLine.textContent !== text) && atEnd();
  if (text) typing.remove();
  if (typed !== !!typing.firstChild) typing.replaceChildren(...(typed ? cue : []));
  if (add) log.append(typing);
  if (statusLine.textContent !== text) statusLine.textContent = text;
  if (stick) log.scrollTop = log.scrollHeight;
}

function line(text, kind) {
  const stick = atEnd();
  const p = document.createElement('p');
  if (kind === 'you' || kind === 'them') {
    const name = document.createElement('b');
    name.className = kind;
    name.textContent = kind === 'you' ? 'You:' : 'Stranger:';
    name.dir = 'ltr';
    p.dir = 'auto';
    p.append(name, ` ${text}`);
  } else {
    p.className = kind;
    p.textContent = `*** ${text}`;
  }
  if (!peerTyping) typing.remove();
  log.insertBefore(p, typing.isConnected ? typing : null);
  if (stick || kind === 'you') log.scrollTop = log.scrollHeight;
}

function notify() {
  if (!document.hidden) return;
  unread += 1;
  document.title = `(${unread}) ${TITLE}`;
}

function quiet() {
  clearTimeout(typingTimer);
  clearTimeout(typingWait);
  typingWait = 0;
  peerTyping = false;
}

function disarm() {
  armed = false;
  clearTimeout(armTimer);
}

function send(m) {
  if (ready) ws.send(JSON.stringify(m));
}

function command(t, text) {
  const c = { t, n: ++count, text };
  pending.push(c);
  send(c);
  return c.n;
}

function search() {
  disarm();
  state = 'waiting';
  gate = command('find');
  hold = Date.now() + 500;
  render();
}

function finish(text) {
  disarm();
  if (document.activeElement === input) input.blur();
  hold = Date.now() + 700;
  state = 'ended';
  peerAway = false;
  quiet();
  line(text, 'part');
  notify();
}

function receive(m) {
  heard = Date.now();
  if (m.online !== undefined) online.textContent = m.online > 1 ? `${m.online} online` : 'only you';
  if (m.s) {
    if (m.s <= seen) return;
    seen = m.s;
    if (m.e < gate) return;
  }
  switch (m.t) {
    case 'ready':
      ready = true;
      everReady = true;
      retries = 0;
      if (m.fresh) {
        seen = 0;
        pending = [];
        if (state === 'chatting') finish('Connection lost');
        else if (state === 'waiting') gate = command('find');
      } else {
        peerAway = m.away;
        pending = pending.filter((c) => c.n > m.n);
        for (const c of pending) send(c);
      }
      break;
    case 'blocked':
      banned = true;
      state = 'idle';
      pending = [];
      disarm();
      log.replaceChildren();
      line('Not available in your region', 'part');
      break;
    case 'ack':
      pending = pending.filter((c) => c.n > m.n);
      return;
    case 'online':
      return;
    case 'beat':
      send({ t: 'seen', s: seen });
      return;
    case 'matched':
      state = 'chatting';
      peerAway = false;
      quiet();
      log.replaceChildren();
      line(m.country ? `Stranger connected (${regions.of(m.country)}${m.unsure ? ' (VPN?)' : ''})` : 'Stranger connected', 'join');
      notify();
      render();
      input.focus();
      return;
    case 'msg':
      quiet();
      line(m.text, 'them');
      notify();
      break;
    case 'ended':
      finish('Stranger disconnected');
      break;
    case 'typing':
      if (state !== 'chatting') return;
      if (m.on === false) {
        quiet();
        break;
      }
      if (!peerTyping && !typingWait) {
        typingWait = setTimeout(() => {
          typingWait = 0;
          peerTyping = true;
          render();
        }, 1000);
      }
      clearTimeout(typingTimer);
      typingTimer = setTimeout(() => {
        quiet();
        render();
      }, 5000);
      break;
    case 'away':
      peerAway = m.on;
      if (m.on) quiet();
      break;
  }
  render();
}

function connect() {
  clearTimeout(retryTimer);
  if (banned) return;
  heard = Date.now();
  const sock = new WebSocket(SOCKET_URL);
  ws = sock;
  sock.onopen = () => sock.send(JSON.stringify({ t: 'hello', id, tz, seen, hidden: document.hidden }));
  sock.onmessage = (e) => {
    if (sock === ws) receive(JSON.parse(e.data));
  };
  sock.onclose = () => {
    if (sock === ws) lost();
  };
}

function lost() {
  ws = null;
  ready = false;
  quiet();
  online.textContent = '';
  retryTimer = setTimeout(connect, Math.min(5000, 400 * 2 ** retries) + Math.random() * 300);
  retries += 1;
  render();
}

function restart() {
  const old = ws;
  ws = null;
  ready = false;
  quiet();
  online.textContent = '';
  if (old) old.close();
  connect();
  render();
}

function press() {
  if (Date.now() < hold) return;
  if (state === 'waiting') {
    state = 'idle';
    gate = command('leave');
    hold = Date.now() + 500;
    render();
    return;
  }
  if (state === 'chatting') {
    if (!armed) {
      armed = true;
      armTimer = setTimeout(() => {
        armed = false;
        render();
      }, 3000);
      render();
      return;
    }
    quiet();
    line('You disconnected', 'part');
  }
  search();
}

for (const button of [go, action]) {
  button.addEventListener('click', press);
  button.addEventListener('keydown', (e) => {
    if (e.repeat) e.preventDefault();
  });
}

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (state !== 'chatting' || !text) return;
  command('msg', text);
  typedAt = 0;
  input.value = '';
  line(text, 'you');
  input.focus();
});

sendButton.addEventListener('mousedown', (e) => e.preventDefault());

input.addEventListener('input', () => {
  if (state !== 'chatting') return;
  if (!input.value) {
    if (typedAt) send({ t: 'typing', on: false });
    typedAt = 0;
    return;
  }
  if (Date.now() - typedAt < 3000) return;
  typedAt = Date.now();
  send({ t: 'typing' });
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && !e.repeat && state !== 'idle') press();
});

document.addEventListener('visibilitychange', () => {
  send({ t: 'hidden', on: document.hidden });
  if (document.hidden) return;
  unread = 0;
  document.title = TITLE;
  if (!ws) connect();
  else if (Date.now() - heard > 25000) restart();
});

window.addEventListener('online', restart);

window.addEventListener('pagehide', (e) => {
  if (!e.persisted) navigator.sendBeacon('/leave', id);
});

document.addEventListener('touchstart', (e) => {
  touchX = e.touches[0].clientX;
  touchY = e.touches[0].clientY;
}, { passive: true });

document.addEventListener('touchmove', (e) => {
  if (e.touches.length > 1 || !e.cancelable) return;
  const dx = e.touches[0].clientX - touchX;
  const dy = e.touches[0].clientY - touchY;
  touchX += dx;
  touchY += dy;
  if (e.target === input && Math.abs(dx) >= Math.abs(dy)) return;
  const room = dy > 0 ? log.scrollTop > 0 : log.scrollHeight - log.scrollTop - log.clientHeight > 1;
  if (!log.contains(e.target) || !room) e.preventDefault();
}, { passive: false });

if (window.visualViewport) {
  visualViewport.addEventListener('resize', () => {
    if (visualViewport.scale !== 1) return;
    page.style.height = `${visualViewport.height}px`;
    window.scrollTo(0, 0);
    log.scrollTop = log.scrollHeight;
  });
  visualViewport.addEventListener('scroll', () => {
    if (visualViewport.scale === 1) window.scrollTo(0, 0);
  });
}

setInterval(() => {
  if (ws && Date.now() - heard > (ready ? 45000 : 15000)) restart();
}, 5000);

render();
connect();
