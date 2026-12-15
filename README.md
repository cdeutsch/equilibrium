<img src="icons/icon-128.png" alt="" width="96" align="right">

# Equilibrium

A Chrome (Manifest V3) extension that finds the video streams a page loads and downloads them, replaying the same Referer, Origin, cookies and custom headers the page itself sent. That is what gets past hotlink protection that rejects a bare URL.

![The download page mid-transfer](docs/screenshots/downloading.png)

## Install

Equilibrium is not on the Chrome Web Store, so it is loaded as an unpacked extension.

1. Clone this repository:

   ```bash
   git clone https://github.com/cdeutsch/equilibrium.git
   ```

2. Open `chrome://extensions` and turn on Developer mode.
3. Click "Load unpacked" and pick the cloned `equilibrium` folder.

To update later, run `git pull` and click the reload icon on the extension's card.

## Use

1. Open the page and start playing the video (the stream is only requested once playback begins).
2. Click the extension icon. The badge shows how many streams were found.
3. Click Download. A tab opens showing progress; keep it open until it says Done.

<img src="docs/screenshots/popup.png" alt="The popup listing the streams found on a page" width="400">

When the transfer finishes the page says so, and if the site refuses a request it turns red and logs the failing URL.

| Complete | Failed |
| --- | --- |
| ![A finished download](docs/screenshots/complete.png) | ![A failed download](docs/screenshots/failed.png) |

## How it works

- `background.js` watches `webRequest` traffic per tab, keeps requests that look like video (progressive files, HLS playlists, DASH manifests) and stores the request headers that went with them. It reads each HLS playlist once, and when one is a master playlist it hides the quality, audio and subtitle playlists that master points at, so the popup lists one entry per video.
- `replay.js` builds the `declarativeNetRequest` session rule that makes the extension's own requests carry those headers. The background uses it while reading a playlist, and the download page for every request it makes.
- `downloader.js` installs that rule scoped to its own tab, then fetches the file or the HLS segments with the browser's cookies.
- `hls.js` parses playlists. The best quality variant is picked automatically.
- `mp4.js` merges a separate fragmented MP4 audio track into the video file without re-encoding: it combines the two init segments, renumbers the audio track and interleaves the fragments by time.
- `ui.js` draws the download page: the log, the progress meter and the falling-glyph background.

## Tests

The MP4 merge and the playlist parser have tests. The merge tests need `ffmpeg` and `ffprobe` on your PATH to make their fixtures, and are skipped without them.

```bash
node --test test/*.test.mjs
```

## Limits

- DRM (Widevine, FairPlay, PlayReady, `SAMPLE-AES`) is not supported and will not be. Plain AES-128 HLS, where the key is served openly to any player, is handled.
- DASH (`.mpd`) streams are listed but cannot be downloaded yet.
- HLS in MPEG-TS form is saved as `.ts` without remuxing. VLC plays it; `ffmpeg -i in.ts -c copy out.mp4` converts it.
- HLS with a separate audio track is merged into one `.mp4` when both tracks are fragmented MP4. When they are MPEG-TS, or the merge fails, they are saved as two files and the ffmpeg merge command is shown.
- Sites that sign URLs with short-lived tokens need the download started soon after the video starts playing.
- Sites that feed the player from script-fetched byte ranges of a single file (YouTube, for example) are not detected.

Only download what you have the right to keep.

## License

[MIT](LICENSE)
