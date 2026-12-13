// Presentation for the download page: log, progress meter, stats and the
// falling-glyph background. Knows nothing about how downloads work.

const $ = (selector) => document.querySelector(selector);
const logEl = $('#log');
const fillEl = $('#fill');
const pctEl = $('#pct');
const titleEl = $('#title');
const badgeEl = $('#badge');
const rxEl = $('#rx');
const rateEl = $('#rate');
const etaEl = $('#eta');
const hintEl = $('#hint');

export function fmtSize(bytes) {
  if (!bytes) return '?';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) {
    bytes /= 1024;
    i++;
  }
  return bytes.toFixed(i ? 1 : 0) + ' ' + units[i];
}

function fmtTime(seconds) {
  const s = Math.max(0, Math.round(seconds));
  const pad = (n) => String(n).padStart(2, '0');
  const h = Math.floor(s / 3600);
  return (h ? h + ':' : '') + pad(Math.floor((s % 3600) / 60)) + ':' + pad(s % 60);
}

// Returns the message element, so a caller can keep updating one line.
export function log(text, className) {
  const line = document.createElement('div');
  line.className = 'line' + (className ? ' ' + className : '');
  const time = document.createElement('span');
  time.className = 'time';
  time.textContent = new Date().toTimeString().slice(0, 8);
  const message = document.createElement('span');
  message.textContent = text;
  line.append(time, message);
  logEl.append(line);
  logEl.scrollTop = logEl.scrollHeight;
  return message;
}

export function setTitle(text) {
  titleEl.textContent = text;
  titleEl.dataset.text = text;
}

const STATES = {
  active: ['ACTIVE', 'Keep this tab open until the transfer completes.'],
  done: ['COMPLETE', 'Transfer complete. You can close this tab.'],
  failed: ['FAILED', 'Transfer failed. See the log below.'],
};

export function setState(state) {
  document.body.dataset.state = state;
  document.body.classList.remove('indeterminate');
  [badgeEl.textContent, hintEl.textContent] = STATES[state];
  if (state === 'done') {
    fillEl.style.width = '100%';
    pctEl.textContent = '100%';
    etaEl.textContent = '00:00';
  } else if (state === 'failed') {
    etaEl.textContent = '--:--';
  }
  rainColor = state === 'failed' ? '#ff3355' : '#00ff7f';
}

let startedAt = 0;
let sample = null;
let rate = 0;

// done/total are in whatever unit the caller counts (bytes or segments);
// bytes is the running byte count, used for the received and rate readouts.
export function progress(done, total, bytes = 0) {
  const now = performance.now();
  if (!startedAt) {
    startedAt = now;
    sample = { t: now, bytes };
  }
  const fraction = total ? Math.min(done / total, 1) : 0;
  document.body.classList.toggle('indeterminate', !total);
  if (total) {
    fillEl.style.width = fraction * 100 + '%';
    pctEl.textContent = Math.floor(fraction * 100) + '%';
  } else {
    pctEl.textContent = '--';
  }
  rxEl.textContent = bytes ? fmtSize(bytes) : '0 B';

  if (now - sample.t >= 500) {
    const instant = (bytes - sample.bytes) / ((now - sample.t) / 1000);
    rate = rate ? rate * 0.7 + instant * 0.3 : instant;
    sample = { t: now, bytes };
    rateEl.textContent = rate > 0 ? fmtSize(rate) + '/s' : '--';
    if (fraction > 0.005 && fraction < 1) {
      etaEl.textContent = fmtTime((((now - startedAt) / 1000) * (1 - fraction)) / fraction);
    }
  }
}

// Falling glyphs.
const GLYPHS = 'アイウエオカキクケコサシスセソタチツテトナニヌネノハヒフヘホマミムメモヤユヨラリルレロワン0123456789ABCDEF<>/|=+*';
const CELL = 16;
let rainColor = '#00ff7f';

function startRain() {
  const canvas = $('#rain');
  const ctx = canvas.getContext('2d');
  let drops = [];

  const resize = () => {
    canvas.width = innerWidth;
    canvas.height = innerHeight;
    const columns = Math.ceil(canvas.width / CELL);
    drops = Array.from({ length: columns }, () => Math.floor((Math.random() * -canvas.height) / CELL));
    ctx.font = `${CELL}px ui-monospace, Menlo, monospace`;
  };
  resize();
  addEventListener('resize', resize);

  let last = 0;
  const frame = (now) => {
    requestAnimationFrame(frame);
    if (now - last < 55) return;
    last = now;
    ctx.fillStyle = 'rgb(2 8 4 / 0.1)';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    for (let i = 0; i < drops.length; i++) {
      const y = drops[i] * CELL;
      if (y >= 0) {
        ctx.fillStyle = Math.random() < 0.06 ? '#e8fff2' : rainColor;
        ctx.fillText(GLYPHS[Math.floor(Math.random() * GLYPHS.length)], i * CELL, y);
      }
      drops[i] = y > canvas.height && Math.random() < 0.03 ? 0 : drops[i] + 1;
    }
  };
  requestAnimationFrame(frame);
}

if (!matchMedia('(prefers-reduced-motion: reduce)').matches) startRain();
