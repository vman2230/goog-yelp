# Goog-Yelp — Bi-Directional Yelp ⇄ Google Maps Review Cross-Poster

Bi-directionally **add and update** restaurant and landmark reviews between **Yelp** and **Google Maps** without re-typing or losing track of edits.

Because neither Yelp nor Google Maps offers a public API endpoint for third-party apps to publish consumer reviews, this project gives you **both** workflows out of the box:

1. **Chrome Extension (Standalone or Synced)**: Works directly inside your logged-in Chrome browser on both **Yelp** and **Google Maps** — captures new or edited reviews from either site, opens the matching place on the other site (clicking **Write a review** or **Edit your review** / **Update review**), and fills out stars + text.
2. **Local Web App + Chrome Extension Sync**: A zero-dependency Python server and web dashboard (`http://127.0.0.1:8765`) backed by SQLite that tracks per-platform sync state (`Yelp` & `Maps` independently), automatically flags the peer platform as **Update needed** whenever you edit a review, works in **Google Chrome on iPhone** over LAN (`--lan`), and optionally resolves exact Google Maps `writeAReviewUri` deep links via the Google Places API (New).

Both **Pre-fill (Safe)** mode (pauses for your final **Post** click) and **Auto-Submit** mode (auto-clicks **Post** only when place match confidence meets your threshold and no verification prompt appears) are supported.

---

## Project Layout

- `extension/` — Manifest V3 Chrome Extension (Yelp capture, Google Maps auto-fill/auto-submit, popup UI, and Local Hub bridge)
- `server/` — Python 3 HTTP server, SQLite storage, place confidence scorer, and Local Review Hub dashboard
- `tests/` — Unit and API integration tests (`unittest`)
- `start.sh` — Launches the Local Review Hub at `http://127.0.0.1:8765`

---

## Quick Start

### 1. Load the Chrome Extension (Option 1 — works standalone!)
1. Open Chrome and go to `chrome://extensions`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked** and select the `extension/` folder inside this repository.
4. Visit any Yelp business page, **Write a Review** page, or your Yelp profile reviews page:
   - On `/writeareview/...`, use the floating **Cross-Post → Google Maps** bar (or simply post on Yelp to auto-save).
   - On your Yelp profile reviews page (`/user_details...`), click **Cross-Post → Google Maps** on any card, or open the extension popup and click **Queue All Profile**.
   - Switch between **Pre-fill (Safe)** and **Auto-Submit (High Confidence)** in the popup at any time.

### 2. Run the Local Review Hub Dashboard (Option 2 — optional sync & tracking)
Requires only Python 3 (no `npm` or `pip` installs needed):

```bash
./start.sh
```

Then open [http://127.0.0.1:8765](http://127.0.0.1:8765) in Chrome.

- The dashboard automatically connects to the Chrome Extension when loaded.
- Click **+ Draft Review** to compose once, or capture reviews from Yelp and manage your queue in one place.
- **Optional Google Places API (New) Key**: In **Settings**, you can add a Google Places API key so **Find Google Match** resolves exact `place_id` and `writeAReviewUri` links before opening Google Maps. Without an API key, the tool automatically falls back to Google Maps search + in-page name/address confidence matching.

### 3. Use in Google Chrome on iPhone
Chrome on iOS does not support browser extensions, so run the Local Review Hub with LAN access enabled and open it directly in Chrome on your iPhone (same Wi‑Fi or Tailscale):

```bash
./start.sh --lan
```

1. Click **iPhone QR** in the top bar on your Mac (or open the printed `http://<your-mac-ip>:8765` URL) and scan the QR code with your **iPhone Camera**.
2. Open the link in **Google Chrome on iPhone** and bookmark it.
3. Draft a review once (or queue reviews from Mac), then tap **Copy & Open Yelp** and **Copy & Open Google Maps** — your review text is copied automatically (even over `http://` LAN) and the place opens right in Yelp or Google Maps.

---

## Running Tests

```bash
python3 -m unittest discover -s tests -v
```
