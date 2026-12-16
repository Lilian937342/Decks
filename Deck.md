# Deck Creation Documentation

This specification describes how to build, bundle, test, and package a **Quadsort Deck** so both human developers and AI coding assistants can produce fully compatible decks on the first try.

---

## 1. File Structure

A deck is packaged either as a `.zip` archive (with or without a single top-level wrapper directory) or served from a local HTTP directory listing for development testing.

```text
deck_root/
├── metadata.json                # Required — deck identity, version, and initial state object
├── algorithm.js                 # Required — bundled Web Worker scheduling script
├── <name>.sqlite | .sqlite3 | .db  # Required — local SQLite 3 database
├── models/                      # Required — card templates (arbitrarily nested subfolders allowed)
│   ├── shared.css               # Optional — shared styles referenced via `../shared.css`
│   ├── shared.js                # Optional — shared script referenced via `../shared.js`
│   └── <model-folder>/          # Recursive paths allowed (e.g. `models/audio/quiz/`)
│       ├── front.html           # Entry HTML (checked in order: front.html, app.html, index.html)
│       ├── back.html            # Optional — enables 3D two-sided flip cards when present
│       ├── *.css                # Inlined automatically when linked via `<link rel="stylesheet">`
│       └── *.js                 # Loaded automatically when linked via `<script src="...">`
├── media/                       # Optional — static assets (images, audio, fonts, JSON, etc.)
└── settings/ (or dashboard/)    # Optional — full-page deck dashboard / settings webapp
    ├── index.html               # Entry HTML (checked in order: index.html, app.html, front.html)
    ├── *.css
    └── *.js
```

### SDK Source Files (`src/`)
- `src/algorithm-bridge.ts` — Typed Web Worker bridge (`createWorkerBridge`, `createSqlProxy`, Drizzle `sqlite-proxy` adapter).
- `src/iframe-bridge.ts` — Typed iframe bridges for card templates (`createCardBridge`) and `/settings` dashboards (`createSettingsBridge`).
- `src/index.ts` — Barrel re-export of all worker and iframe bridge helpers and TypeScript types.

### Validation Rules on `.zip` Import
- **Required**: `metadata.json`, `algorithm.js`, one `.sqlite`/`.sqlite3`/`.db` file at the deck root, and a `models/` directory containing at least one file.
- **No `models/` depth restriction**: `models/` can be nested recursively; any path can be returned in `card.versoPath`.
- **Unsafe paths rejected**: Entries containing `..` segments are rejected. `__MACOSX/`, `.DS_Store`, and `Thumbs.db` are ignored automatically.
- **Large `media/` folders**: Core files (`metadata.json`, `algorithm.js`, DB, `models/`, `settings/`) install immediately so the deck is usable right away; `media/` extracts asynchronously in the background.

---

## 2. `metadata.json` Contract

`metadata.json` must be a valid JSON object at the deck root.

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `name` | `string` | Yes | Non-empty display name shown in the Decks list and study header. |
| `description` | `string` | Yes | Short description of the deck (may be empty string `""`). |
| `version` | `string \| number` | Yes | Deck version string (e.g. `"1.0.0"`). Numbers are coerced to strings. |
| `baseState` | `object` | Yes | Initial JSON object stored in the host database's `state` column (`state` or `base_state` are also accepted aliases). |
| `id` | `string` | No | Optional slug identifier used for deduplication and in-place overwrites on reimport. |

```json
{
  "id": "music-ear-training",
  "name": "Music Ear Training",
  "description": "Interval, chord, and progression recognition with adaptive scheduling.",
  "version": "1.0.0",
  "baseState": {
    "dailyNewLimit": 15,
    "autoPlayAudio": true,
    "difficulty": "standard"
  }
}
```

---

## 3. Database (`.sqlite` / `.db`)

- Each deck ships its own SQLite 3 database file (`.sqlite`, `.sqlite3`, or `.db`) at the deck root.
- The host app **never inspects or imposes a schema** on this database—only your `algorithm.js` worker and optional `settings/` dashboard query it via the `sql` bridge action.
- Any `run` (write) query automatically schedules a debounced save back to persistent storage.
- **Deck-level settings** do **not** need a table in your `.sqlite` file; store them in the host's persisted `state` JSON object (initialized from `metadata.json`'s `baseState`, readable/writable from both `algorithm.js` and `settings/`).

### Supported SQL Methods

| `method` | Returns | Typical Use |
| --- | --- | --- |
| `'all'` | `unknown[][]` (positional rows) | `SELECT ...` returning multiple rows |
| `'get'` | `unknown[] \| undefined` (single positional row) | `SELECT ... LIMIT 1` or aggregates |
| `'values'` | `unknown[][]` (positional rows) | Drizzle ORM `sqlite-proxy` compatibility |
| `'run'` | `[]` | `INSERT`, `UPDATE`, `DELETE`, `CREATE TABLE` |

> Always use parameterized queries (`?` placeholders with `params` array). Supported parameter types are `string`, `number` (finite), `boolean` (converted to `1`/`0`), `Uint8Array`, and `null`.

### Using Drizzle ORM (`drizzle-orm/sqlite-proxy`)

The worker bridge exposes a built-in `bridge.sql` proxy (also available standalone via `createSqlProxy`) with a `drizzleCallback` adapter ready for Drizzle ORM:

```ts
import { drizzle } from 'drizzle-orm/sqlite-proxy';
import * as schema from './schema';
import { createWorkerBridge } from './algorithm-bridge';

const bridge = createWorkerBridge({ /* handlers */ });
const db = drizzle(bridge.sql.drizzleCallback, { schema });
```

---

## 4. Algorithm Web Worker (`algorithm.js`)

`algorithm.js` is executed by the host inside an isolated **Web Worker** created from a `Blob` URL.

> **Important bundling rule**: Because `algorithm.js` runs from a `Blob` URL without a module resolver, **bundle it into a single standalone JavaScript file** (e.g., via `esbuild`, `vite`, or `rollup` with `format: 'iife'`) with all dependencies (including `algorithm-bridge.ts` and `drizzle-orm`) inlined.

Use `src/algorithm-bridge.ts` to handle the messaging protocol safely.

### Message Protocol Reference

#### Host → Worker

1. **`state`** (push notification — no response expected)
   Sent immediately on worker startup **and** again whenever the deck's `/settings` dashboard updates the deck's persisted `state`.
   ```ts
   {
     action: 'state',
     payload: {
       bridgeId: string,
       subjectId: string,
       state: Record<string, unknown>,
     }
   }
   ```

2. **`urgency`** (RPC — expects response `{ urgency: number }` or `number`)
   Called by the host's Deficit Round Robin session scheduler to adjust priority across multiple active decks.
   - `< 0`: Deck is currently ineligible (e.g., no due cards).
   - `0` to `1`: Lower priority.
   - `> 1`: Boosted urgency.

3. **`queue`** (RPC — expects response `{ queue: DeckCard[] }` or `DeckCard[]`)
   Requests the next cards to preload and display.
   ```ts
   // Request payload
   { limit?: number } // User-configurable preload buffer size (default: 3)
   ```
   **Card shape (`DeckCard`)**:
   ```ts
   {
     id?: string,                    // Strongly recommended: stable unique ID for zero-reload preloading
     title?: string,                 // Optional label shown in sorted history
     versoPath: string,              // Relative to deck root, e.g. "models/flashcard"
     data: Record<string, unknown>,  // Card content passed to front/back iframes
     state: Record<string, unknown>, // Card-level state passed to front/back iframes
     endState?: Record<string, unknown>,
   }
   ```
   > **Preloading contract**: The host preloads and prerenders all `limit` cards behind the top card. As each card is reviewed, the host requests a fresh `queue` with `limit` and appends only cards whose key (`card.id` or `card.data.id`) is not already queued. Returning stable `id`s guarantees zero iframe reloads and instant transitions.

4. **`review`** (RPC — expects response `{ ok: true, ... }`)
   Sent after the user swipes or rates a card.
   ```ts
   // Request payload
   {
     card: DeckCard,       // Includes any `endState` reported by the card iframe before review
     rating: 1 | 2 | 3 | 4,// 1 = Again, 2 = Hard, 3 = Good, 4 = Easy (mapped from swipe direction in app preferences)
     flipped: boolean,     // True if a two-sided card was flipped at least once
     isFlipped: boolean,   // True if the back side was facing up when rated
     flipCount: number,    // Number of flips performed on this card
     hasBack: boolean,     // True if the model has a `back.html`
   }
   ```

#### Worker → Host (via `bridge.requestHost`)

Every outgoing message from the worker must include `bridge: bridgeId` (handled automatically by `createWorkerBridge`, which waits for `ready` before sending).

| Action | Payload | Response |
| --- | --- | --- |
| `'sql'` | `{ sql: string, params?: unknown[], method?: 'run' \| 'all' \| 'get' \| 'values' }` | Rows (`unknown[][]`, `unknown[]`, or `[]`) |
| `'updateState'` / `'setState'` | `{ state: Record<string, unknown> }` | `{ ok: true, state }` |
| `'patchState'` | `{ patch: Record<string, unknown> }` | `{ ok: true, state }` |

#### RPC Response & Error Envelope
- **Success**: `{ action: 'response', requestId, payload, bridge }`
- **Error**: `{ action: 'response', requestId, error: 'Error message', bridge }` (top-level `error` field—handled automatically by `createWorkerBridge`).

### Complete `algorithm.js` Example

```ts
import { createWorkerBridge, type DeckCard } from './algorithm-bridge';

interface DeckState {
  dailyNewLimit: number;
  autoPlayAudio: boolean;
}

const bridge = createWorkerBridge<DeckState>({
  autoAttach: true,

  onState({ state }) {
    // Runs on startup AND whenever the user updates settings in `/settings`
    console.log('Deck state updated:', state);
  },

  async onUrgency() {
    const row = await bridge.sql.get('SELECT COUNT(*) FROM cards WHERE due_at <= ?', [Date.now()]);
    const dueCount = Number(row?.[0] ?? 0);
    return { urgency: dueCount > 0 ? 1.2 : 0.6 };
  },

  async onQueue({ limit = 3 }) {
    const rows = await bridge.sql.all(
      'SELECT id, front, back, audio, reps, model FROM cards ORDER BY due_at ASC LIMIT ?',
      [limit],
    );
    const deckState = bridge.getState();

    const queue: DeckCard[] = rows.map((row) => ({
      id: String(row[0]),
      title: String(row[1]),
      versoPath: String(row[5] || 'models/flashcard'),
      data: {
        id: String(row[0]),
        front: String(row[1]),
        back: String(row[2]),
        audio: row[3] ? String(row[3]) : null,
      },
      state: {
        reps: Number(row[4] || 0),
        autoPlayAudio: Boolean(deckState.autoPlayAudio),
      },
    }));

    return { queue };
  },

  async onReview({ card, rating, flipped }) {
    const id = card.id ?? String(card.data.id ?? '');
    if (!id) return { ok: false };

    const intervalsMs: Record<1 | 2 | 3 | 4, number> = {
      1: 60_000,
      2: 5 * 60_000,
      3: 30 * 60_000,
      4: 2 * 60 * 60_000,
    };

    const delta = rating === 1 ? 0 : 1;
    await bridge.sql.run(
      'UPDATE cards SET reps = reps + ?, due_at = ? WHERE id = ?',
      [delta, Date.now() + intervalsMs[rating], id],
    );

    return { ok: true, rating, flipped };
  },
});
```

---

## 5. Card Templates (`models/**`)

Cards render inside sandboxed iframes:
- **Browser web**: Served via the `/sw-data.js` Service Worker under `/__data__/__card__/<id>.html` with `sandbox="allow-scripts allow-forms allow-same-origin"`.
- **Native mobile (iOS / Android)**: Loaded from an in-memory `Blob` URL with `sandbox="allow-scripts allow-forms"`.

### Single-Sided vs. Two-Sided Flip Cards
- **Single-sided card**: Folder contains `front.html`, `app.html`, or `index.html` (and **no** `back.html`). Renders one interactive iframe.
- **Two-sided flip card**: Folder contains a front entry (`front.html`, `app.html`, or `index.html`) **and** `back.html`.
  - The host renders two iframes (one on each face of a 3D flippable card).
  - Clicking non-interactive areas inside either iframe flips the full card automatically.
  - Add `data-no-flip` to any custom element inside a two-sided card that should handle clicks without triggering a flip (native `button`, `a`, `input`, `textarea`, `select`, `label`, `audio`, `video`, `[role="button"]` are already excluded).
  - Both sides receive a `flipped` event whenever the card flips.

### Asset Resolution & Media Loading
1. **Local CSS & JS (DOM-parsed, confined to deck root)**:
   - `<link rel="stylesheet" href="...">` referencing local files is read and inlined into `<style>` tags so relative CSS `url(...)` rules resolve against `<base href>` (`media/`).
   - `<script src="...">` referencing local files is served directly through `/__data__/...` on browser web (preserving real filenames in DevTools and relative ES module `import`s) and safely inlined on native mobile / fallback environments.
   - Bounded `../` relative paths are supported up to **2 ancestor directories** above the HTML folder, strictly confined inside `deck_root/` (e.g. `../shared.css` or `../../common/theme.css`).
2. **Static media via `<base href>`**:
   - The host injects `<base href="...">` pointing to `deck_root/media/` (served natively via Capacitor on mobile and via the `/__data__/` Service Worker from IndexedDB in browser).
   - Reference any file inside `media/` directly by its path relative to `media/`:
     ```html
     <img src="diagrams/chord-c.svg" alt="C Major" />
     <audio src="clips/interval-5th.mp3" controls></audio>
     ```
   - Dynamic `fetch('clips/interval-5th.mp3')` or `new Audio('clips/interval-5th.mp3')` inside your scripts also resolve against `media/` automatically.

### Using `src/iframe-bridge.ts` in Cards

```ts
import { createCardBridge } from './iframe-bridge';

interface CardData {
  front: string;
  back: string;
  audio?: string | null;
}

interface CardState {
  reps: number;
  autoPlayAudio: boolean;
}

const card = createCardBridge<CardData, CardState>({
  onState({ data, state, side }) {
    document.getElementById('front')!.textContent = data.front;
    const backEl = document.getElementById('back');
    if (backEl) backEl.textContent = data.back;

    if (side === 'front' && state.autoPlayAudio && data.audio) {
      new Audio(data.audio).play().catch(() => {});
    }
  },
  onFlipped({ isFlipped }) {
    console.log('Card is now showing:', isFlipped ? 'back' : 'front');
  },
});

// 1. Flip a two-sided card programmatically
document.getElementById('flipBtn')?.addEventListener('click', () => {
  card.haptic('light');
  void card.flip(); // or card.flip('back') / card.flip(true)
});

// 2. Allow dragging the card out from a specific handle inside the iframe
//    (Sets `touch-action: none` and hands off pointer tracking to the host app)
const headerEl = document.getElementById('dragHandle');
if (headerEl) {
  card.bindDragHandle(headerEl);
}
// Or call manually on pointerdown:
// el.addEventListener('pointerdown', (e) => card.startDrag(e));

// 3. Trigger mobile haptic feedback ('light' | 'medium' | 'heavy' | 'success' | 'warning' | 'error' | 'selection' | { type: 'vibrate', duration: 30 })
document.getElementById('checkBtn')?.addEventListener('click', () => {
  card.haptic('success');
});

// 4. Trigger swipe & review programmatically (rating 1..4 or 'left' | 'down' | 'right' | 'up')
document.querySelectorAll<HTMLButtonElement>('[data-rating]').forEach((btn) => {
  btn.addEventListener('click', () => {
    const rating = Number(btn.dataset.rating) as 1 | 2 | 3 | 4;
    void card.sort(rating);
  });
});

// Optional: record custom answer metrics before swiping (delivered to algorithm.js as `review.card.endState`)
// await card.updateEndState({ userTyped: 'G4', responseMs: 1420 }, 'G4 (1.4s)');
```

#### Card Bridge API Summary

| Method | Raw `postMessage` Action | Description |
| --- | --- | --- |
| `card.ready` | — | `Promise<CardStatePayload>` resolving once the host sends the initial `state`. |
| `card.onState(fn)` | incoming `state` | Subscribes to card context (`cardId`, `subjectId`, `subjectName`, `side`, `hasBack`, `isFlipped`, `hasFlipped`, `data`, `state`). |
| `card.onFlipped(fn)` | incoming `flipped` | Subscribes to flip notifications (`isFlipped`, `hasFlipped`, `flipCount`, `side`). |
| `card.flip(force?)` | `flip` (`{ flipped? \| toSide? }`) | Flips a two-sided card (pass `boolean` or `'front' \| 'back'` to force a side, or omit to toggle). |
| `card.startDrag(eventOrPos)` | `dragStart` (`{ x, y, pointerId?, pointerType? }`) | Starts a card swipe drag from inside the iframe; the host takes over `pointermove` and `pointerup` tracking immediately. Use `touch-action: none` on draggable regions. |
| `card.bindDragHandle(el, opts?)` | `dragStart` | Convenience helper that sets `touch-action: none` and forwards `pointerdown` on `el` to `card.startDrag`. |
| `card.haptic(input?)` | `haptic` (`{ type, style?, notificationType?, duration? }`) | Triggers native Capacitor Haptics on mobile (`light`, `medium`, `heavy`, `success`, `warning`, `error`, `selection`, or `{ type: 'vibrate', duration }`), respecting the user's haptics setting. |
| `card.updateEndState(endState, summary?)` | `updateState` | Merges `endState` into `card.endState` (sent to `algorithm.js` on review) and sets optional short bucket `summary`. |
| `card.sort(ratingOrDir)` | `sort` | Animates the card off the pile and triggers review (`1 \| 2 \| 3 \| 4` or `'left' \| 'down' \| 'right' \| 'up'`). |
| `card.review({ rating?, direction?, endState?, autoSwipe? })` | `review` | Sends a review directly to `algorithm.js` (set `autoSwipe: true` to also swipe the card away). |
| `card.getState()` | `getState` | Explicitly fetches the latest card context from the host. |

#### Detailed Iframe Event Reference (Raw `postMessage`)

If you are not using `iframe-bridge.ts`, you can post events directly via `window.parent.postMessage(...)`. Including `card: cardId` is recommended (and optional—the host also identifies the owning card from `event.source`).

1. **Flip card (`flip` / `card:flip`)**
   ```js
   // Toggle front <-> back
   window.parent.postMessage({ card: cardId, action: 'flip', payload: {} }, '*');
   // Force a specific side
   window.parent.postMessage({ card: cardId, action: 'flip', payload: { toSide: 'back' } }, '*');
   // Or boolean: { flipped: true | false }
   ```
   If `requestId` is provided, replies `{ ok: boolean, hasBack: boolean, isFlipped: boolean, hasFlipped: boolean, flipCount: number }`.

2. **Start card swipe drag (`dragStart` / `drag:start`)**
   Lets designated regions inside an interactive iframe initiate a normal host card drag. Set `touch-action: none` on the draggable element so mobile browsers do not cancel the gesture to scroll.
   ```js
   handleEl.style.touchAction = 'none';
   handleEl.addEventListener('pointerdown', (e) => {
     if (e.button !== 0 && e.pointerType === 'mouse') return;
     window.parent.postMessage({
       card: cardId,
       action: 'dragStart',
       payload: {
         x: e.clientX,             // iframe-local coordinates (converted to host viewport automatically)
         y: e.clientY,
         pointerId: e.pointerId,
         pointerType: e.pointerType,
       },
     }, '*');
   });
   ```
   - Once received, the host disables pointer events on the iframe and tracks `pointermove` and `pointerup` directly on the main window (with an automatic touch-capture relay fallback on mobile WebViews).
   - Pass `coordinateSpace: 'host'` only if you already converted coordinates to host viewport space.

3. **Haptic feedback (`haptic` / `haptics` / `vibrate`)**
   Available in both **card** iframes and **`/settings`** dashboards. Uses native `@capacitor/haptics` on iOS/Android with a `navigator.vibrate` fallback on mobile web, and automatically respects the user's **Haptic feedback** app preference.
   ```js
   // Impact: 'light' | 'medium' | 'heavy'
   window.parent.postMessage({ action: 'haptic', payload: { type: 'impact', style: 'medium' } }, '*');
   // Notification: 'success' | 'warning' | 'error'
   window.parent.postMessage({ action: 'haptic', payload: { type: 'notification', notificationType: 'success' } }, '*');
   // Selection tick: 'selection' | 'selectionStart' | 'selectionChanged' | 'selectionEnd'
   window.parent.postMessage({ action: 'haptic', payload: { type: 'selection' } }, '*');
   // Timed vibration (clamped 10–1000 ms)
   window.parent.postMessage({ action: 'haptic', payload: { type: 'vibrate', duration: 35 } }, '*');
   ```

---

## 6. Deck Dashboard / Settings (`settings/` or `dashboard/`)

An optional full-screen webapp placed in `settings/` (preferred) or `dashboard/` with an entry file (`index.html`, `app.html`, or `front.html`). When present, Quadsort displays a **Dashboard** button on the deck card, in the dev server panel, and in the study top bar.

Unlike card iframes, the settings webapp allows natural scrolling and has direct access to both the deck's persisted `state` in the host database **and** the deck's local `.sqlite` database.

### Using `src/iframe-bridge.ts` in `/settings`

```ts
import { createSettingsBridge } from './iframe-bridge';

interface DeckState {
  dailyNewLimit: number;
  autoPlayAudio: boolean;
}

const settings = createSettingsBridge<DeckState>({
  async onState({ subjectName, version, state }) {
    document.getElementById('title')!.textContent = `${subjectName} (v${version})`;
    (document.getElementById('limit') as HTMLInputElement).value = String(state.dailyNewLimit ?? 15);
    (document.getElementById('autoplay') as HTMLInputElement).checked = Boolean(state.autoPlayAudio);

    // Query deck's local SQLite database for dashboard statistics
    const stats = await settings.sql.get('SELECT COUNT(*), COALESCE(SUM(reps), 0) FROM cards');
    document.getElementById('stats')!.textContent = `${stats?.[0] ?? 0} cards · ${stats?.[1] ?? 0} reviews`;
  },
});

document.getElementById('saveBtn')!.addEventListener('click', async () => {
  const dailyNewLimit = Number((document.getElementById('limit') as HTMLInputElement).value);
  const autoPlayAudio = (document.getElementById('autoplay') as HTMLInputElement).checked;

  // Persists to the host SQLite `subjects.stateJson` column AND pushes live `state` to algorithm.js
  await settings.patchState({ dailyNewLimit, autoPlayAudio });

  // Optional: ask host to refresh preloaded cards if this deck is currently active
  await settings.refreshQueue();
});
```

#### Settings Bridge API Summary

| Method | Description |
| --- | --- |
| `settings.ready` | `Promise<DeckSettingsStatePayload>` resolving once initial deck metadata & state arrive. |
| `settings.onState(fn)` | Called on initial load and after every state update (`subjectId`, `subjectName`, `description`, `version`, `root`, `isTestDeck`, `state`). |
| `settings.getState()` | Fetches the latest persisted JSON `state` from the host. |
| `settings.setState(nextState)` / `updateState(nextState)` | Replaces the entire persisted `state` object in the host DB and notifies the live `algorithm.js` worker. |
| `settings.patchState(patch)` | Shallow-merges `patch` into the persisted `state` object and notifies the live `algorithm.js` worker. |
| `settings.sql` | Direct SQL proxy (`run`, `all`, `get`, `values`, `drizzleCallback`) against the deck's `.sqlite` database. |
| `settings.refreshQueue()` | Refreshes the active card queue if this deck is currently on screen. |
| `settings.haptic(input?)` | Triggers native mobile haptic feedback (`light`, `medium`, `heavy`, `success`, `warning`, `error`, `selection`, or `{ type: 'vibrate', duration }`). |

---

## 7. Development & Packaging Workflow

### Rapid Testing with a Local Dev Server
1. Serve your built deck directory with any static HTTP server that exposes directory listings (e.g., `npx http-server ./dist-deck -p 8081 --cors` or `python3 -m http.server 8081`).
2. In Quadsort, open **Decks → Dev server testing**, enter your server URL, click **Pull from server**, and click **Start test session** (or **Dashboard** to test `/settings`).
3. Toggle **Sync media folder in background** off after the first pull to re-pull code/DB changes near-instantly while keeping cached media intact.

### Packaging for Distribution (`.zip`)
1. Bundle `algorithm.js` as a standalone self-contained file (no external `import` statements).
2. Bundle any TypeScript scripts used by `models/**` and `settings/**` into plain browser `.js` files referenced by `<script src="...">`.
3. Zip the deck root so `metadata.json`, `algorithm.js`, `*.sqlite`/`.db`, `models/`, optional `media/`, and optional `settings/` sit at the root (or inside one single top-level folder).
4. Import in Quadsort via **Decks → Import deck archive** (enable **Overwrite existing deck** to update an already-imported deck in place).
