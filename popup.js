const listEl = document.querySelector('#list');
const emptyEl = document.querySelector('#empty');

const LABELS = { file: 'File', hls: 'HLS', dash: 'DASH' };

function fmtSize(bytes) {
  if (!bytes) return '';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  while (bytes >= 1024 && i < units.length - 1) {
    bytes /= 1024;
    i++;
  }
  return bytes.toFixed(i ? 1 : 0) + ' ' + units[i];
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

// What a master playlist offers, e.g. "1920x1080, 5 qualities".
function describeMaster(master) {
  if (!master) return '';
  const n = master.qualities;
  return [master.resolution, `${n} ${n === 1 ? 'quality' : 'qualities'}`].filter(Boolean).join(', ');
}

const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });

async function render() {
  const all = (await chrome.runtime.sendMessage({ type: 'list', tabId: tab.id })) ?? [];
  // Playlists that a listed master points at are downloaded through it.
  const entries = all.filter((e) => !e.parent);
  listEl.replaceChildren();
  emptyEl.hidden = entries.length > 0;

  for (const entry of entries) {
    const url = new URL(entry.url);
    const li = el('li');
    li.append(el('span', 'kind', LABELS[entry.kind]));

    const info = el('div', 'info');
    const name = el('div', 'name', decodeURIComponent(url.pathname.split('/').pop() || url.hostname));
    name.title = entry.url;
    info.append(name, el('div', 'meta', [url.hostname, describeMaster(entry.master), fmtSize(entry.size)].filter(Boolean).join(' · ')));
    li.append(info);

    const button = el('button', '', 'Download');
    if (entry.kind === 'dash') {
      button.disabled = true;
      button.title = 'DASH streams are not supported yet';
    }
    button.addEventListener('click', () => {
      const query = new URLSearchParams({ tab: tab.id, id: entry.id, title: tab.title ?? 'video' });
      chrome.tabs.create({ url: chrome.runtime.getURL('downloader.html') + '?' + query });
    });
    li.append(button);
    listEl.append(li);
  }
}

document.querySelector('#clear').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'clear', tabId: tab.id });
  render();
});

render();
