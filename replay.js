// The headers a page sent with a stream request, as declarativeNetRequest
// modifyHeaders entries, so the extension's own requests for that stream
// look like the page's. `minimal` is the fallback when Chrome refuses one
// of the full set: just Referer and Origin, which are what hotlink
// protection usually checks.
export function replayHeaders(entry) {
  const has = (name) => entry.headers.some((h) => h.name.toLowerCase() === name);
  const full = entry.headers.map((h) => ({ header: h.name, operation: 'set', value: h.value }));
  for (const name of ['origin', 'referer']) {
    if (!has(name)) full.push({ header: name, operation: 'remove' });
  }
  const minimal = full.filter((h) => ['origin', 'referer'].includes(h.header.toLowerCase()));
  return { full, minimal };
}

// Installs a session rule replaying the entry's headers on the requests
// `condition` matches, falling back to the minimal set. Returns a function
// that removes the rule again.
export async function installReplayRule(id, entry, condition) {
  const { full, minimal } = replayHeaders(entry);
  const install = (requestHeaders) =>
    chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [id],
      addRules: [{ id, priority: 1, action: { type: 'modifyHeaders', requestHeaders }, condition }],
    });
  try {
    await install(full);
  } catch (err) {
    console.warn('Full header replay rejected, falling back to Referer/Origin', err);
    await install(minimal);
  }
  return () => chrome.declarativeNetRequest.updateSessionRules({ removeRuleIds: [id] });
}
