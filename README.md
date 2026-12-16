# ProSmart Smart Home Drawing Analyzer

Migrated off Google AI Studio (project `e7f9a27a-3368-4e04-9b12-657355e7eed9`).

## Shape
- **Frontend**: React 19 + Vite + Tailwind, built to `dist/` and served as Worker static assets.
- **API**: `POST /api/analyze-drawing` handled by `worker/index.ts` -> `worker/analyzeDrawing.ts`,
  which calls Gemini over REST (`worker/gemini.ts`). The key is the Worker secret `GEMINI_API_KEY`
  and never enters the browser bundle.
- `server.ts` is the original AI Studio Express server, kept only for local development
  (`npm run dev` with `GEMINI_API_KEY` in `.env`).

## Commands
```
npm install --legacy-peer-deps
npm run build      # -> dist/
npx tsc --noEmit   # type check
npm run dev        # local dev via the old Express server
```

## Deploy (Cloudflare Worker)
The Worker name must stay `prosmart-switches-analyzer` to match `wrangler.jsonc`.

1. Cloudflare dashboard -> Workers & Pages -> Create -> Connect to Git -> this repo.
2. Build command `npm run build`, deploy command `npx wrangler deploy`, Node 22.
3. Add the secret `GEMINI_API_KEY` (Workers -> Settings -> Variables and Secrets).

## Analysis paths (what runs when)

| Input | Engine | Network | Label in the UI |
| --- | --- | --- | --- |
| `.dxf` | `parseDxfFile` reads block inserts, text labels and device-named layers straight from the geometry | **none** | `DXF vector · offline` / `No API used` |
| PDF / image, key present | Gemini reads the sheet (`mode: 'full'`), through the client queue | `/api/analyze-drawing` | `Gemini` |
| PDF / image, key missing, quota, timeout, bad answer, or no symbols found | `runLocalDrawingAnalysis` (deterministic circle-and-stem counter) | **none** | `Local · approximate` |

Every detection carries its own `source` (`cad_vector`, `ai_vision`, `local`, `manual`) so the review
table and the drawing card never claim more than what produced them.

### Local counter: what it can and cannot read
- Reads: the standard wall-switch symbol (small circle plus one or two stems, each ending in 1-4
  short parallel strokes). Gang = stroke count, one-way = hollow circle, two-way = filled circle.
- Adaptive ink threshold (Otsu on the page's own histogram) and a radius range scaled to the
  rendered image size, so light scans and heavy plots both separate.
- Does **not** read: text, sheet type, legend, room names, shutter/AC/gateway symbols, or a photo
  of a hand sketch. Those limits are printed in the UI under the result.
- Everything it returns is `status: 'unreviewed'` and `approximate: true`.

### Gemini throttle (`src/services/geminiQueue.ts`)
One request in flight, a minimum gap between requests, automatic retry with exponential backoff
(5 s, 10 s; 3 attempts) on 429/quota/busy, then the local path.

The default gap is **12 s**, because the free tier for `gemini-4-hydrogen` allows 5 requests per
minute (60000 / 12000 = 5). It is adjustable in the Drawings tab ("Gemini gap": 12 s / 8 s / 6 s /
4 s / 1 s for a paid tier) and the choice is remembered in `localStorage`. The UI shows which
drawing is running, how many are waiting, and the retry countdown.

## Placement advice (Zigbee + Wi-Fi, fully local)

`src/utils/placementAdvisor.ts` turns the placed devices into a recommendation, with no API call:

- best gateway / access-point position (grid search over the device bounding box, scored by
  devices covered, tie-broken by distance to the centroid),
- devices out of reach, and devices in the outer band where one wall decides it,
- what to move or add, including a second position when a page has more devices than one hub
  carries, or when a page has no hub at all.

Basis: the drawing's own width for scale, the indoor radius × wall factor for reach, and a mesh hop
through a mains-powered switch on Zigbee/Thread (no hop on Wi-Fi). Walls are **not** read from the
plan; the wall type is one blanket factor, and the panel says so.

## Verified
- `npm run build` succeeds (dist ~1.9 MB).
- `npx tsc --noEmit` clean.
- Worker routing tested locally: asset passthrough, 405 on GET /api, 400 without an image,
  503 with a clear message when the secret is missing.
- `npx wrangler deploy --dry-run`: bundles clean (34.7 KiB, 9.6 KiB gzip), sees the ASSETS binding
  and the 7 built asset files.
- Browser-tested with headless Chrome against the built app and a stub API:
  - DXF upload made **0** API calls and produced 4 detections from a 3-INSERT + 1-text test file.
  - "Local only" on a test image made **0** API calls and labelled every item approximate.
  - Two drawings queued with "1 drawing(s) waiting in queue"; with the 12 s default three queued
    drawings landed 12.05 s and 12.01 s apart, and a 4 s choice survived a page reload.
  - Quota mode: 3 attempts at 5 s and 10 s backoff, then the local fallback.
  - Missing key on the Worker: 1 call, no retry, straight to the local path.
  - Planner: 0% coverage with no hub, 50% after placing the recommended one, Wi-Fi advice on the
    Wi-Fi tab with its own 0.65 wall factor.
- Report fixes verified on the exported PDF (pdftotext of a real export):
  - DXF with SW1..SW4 + shutter + GATEWAY: floor table `1 dwg`, section 1 `1 found on the plan`,
    section 4 `Coordinators in Use 1 (0 placed by hand, 1 from the drawing)`, `100% devices covered,
    6 nodes reachable, 0 dead-zone warnings`.
  - PNG (7 switches + shutter + AC, no gateway on the plan): floor table `1 dwg`,
    `1 recommended`, `0% covered, 9 dead-zone warnings` — the honest reading when nothing is drawn.
- Not yet verified: a real Gemini analysis through the Worker (needs the key), and the live deploy.

## Gateways read from a drawing

`gatewayDetectionsAsHubs()` in `src/utils/calculator.ts` turns every `category: 'gateway'` detection
into a coordinator at its own coordinates. `calculateZigbeeMeshStatus`, the planner advice, the wave
map and the reports all use `collectCoordinatorHubs()`, so a plan that already shows its gateway is
never reported as "0% covered, place a gateway". The report says "Gateways Found on the Plan" and
"Coordinators in Use (n placed by hand, m from the drawing)" instead of "recommended".
