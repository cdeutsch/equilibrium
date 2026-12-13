# Video Download

A Chrome (Manifest V3) extension that finds the video streams a page loads and downloads them, replaying the same Referer, Origin, cookies and custom headers the page itself sent. That is what gets past hotlink protection that rejects a bare URL.

## Install

1. Open `chrome://extensions`.
2. Turn on Developer mode.
3. Click "Load unpacked" and pick this folder.

## Use

1. Open the page and start playing the video (the stream is only requested once playback begins).
2. Click the extension icon. The badge shows how many streams were found.
3. Click Download. A tab opens showing progress; keep it open until it says Done.

## How it works

- `background.js` watches `webRequest` traffic per tab, keeps requests that look like video (progressive files, HLS playlists, DASH manifests) and stores the request headers that went with them.
- `downloader.js` installs a `declarativeNetRequest` session rule scoped to its own tab that rewrites its outgoing requests to carry those headers, then fetches the file or the HLS segments with the browser's cookies.
- `hls.js` parses playlists. The best quality variant is picked automatically.

## Limits

- DRM (Widevine, FairPlay, PlayReady, `SAMPLE-AES`) is not supported and will not be. Plain AES-128 HLS, where the key is served openly to any player, is handled.
- DASH (`.mpd`) streams are listed but cannot be downloaded yet.
- HLS in MPEG-TS form is saved as `.ts` without remuxing. VLC plays it; `ffmpeg -i in.ts -c copy out.mp4` converts it.
- HLS with a separate audio track is saved as two files, with the ffmpeg merge command shown.
- Sites that sign URLs with short-lived tokens need the download started soon after the video starts playing.
- Sites that feed the player from script-fetched byte ranges of a single file (YouTube, for example) are not detected.

Only download what you have the right to keep.
