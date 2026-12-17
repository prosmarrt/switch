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
| PDF / image | Gemini reads the sheet (`mode: 'full'`), through the client queue | `/api/analyze-drawing` | `Gemini` |
| PDF / image, only when the user presses **Local only** | `runLocalDrawingAnalysis` (deterministic circle-and-stem counter) | **none** | `Local · approximate`, or refused |

If Gemini fails (no key, quota, timeout, bad answer) the app **stops with an explanation and adds
nothing**. It never quietly substitutes a local estimate for a real read: the offline counter is an
explicit choice on the drawing card, and its result never replaces a Gemini result on its own.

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

### Plausibility guard (why the counter can refuse)
Wall hatching, door swings and window symbols all contain circles and short strokes, so on a real
scanned plan the counter can return hundreds of "switches". `runLocalDrawingAnalysis` measures five
things and refuses the page when the picture is not made of switch symbols:

| Signal | Measure | Fires when |
| --- | --- | --- |
| Density | detections per megapixel of the analysed page | > 80/MP (hard limit, refuses alone) |
| One-class share | share of hits reading as 1-gang | > 90% with 40+ hits |
| Spacing | nearest-neighbour coefficient of variation | < 0.25 with 40+ hits (regular pitch = hatch) |
| Alignment | hits sharing one horizontal band | 15+ in a band with 40+ hits (hatch rows) |
| Ring quality | median ring coverage of accepted hits | < 0.72 with 30+ hits |

The density limit alone, or any two of the others, and the result is refused: no detections are
written, the drawing card shows the measured numbers and the reason, and the app says to run the
sheet through Gemini instead.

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
  - "Local only" on a clean test image made **0** API calls and counted 10 symbols.
  - A photo-like 2.2 MP sheet of tiled glyphs: 539 hits, 250/MP, 99% one-gang, 32 in one band —
    refused, 0 devices written, reason shown on the card.
  - Gemini quota failure: 3 attempts, then "Gemini could not read … nothing was counted", 0 devices,
    no local fallback.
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

## Project symbol legend (ProSmart "SWITCHES SYMBOLS LEGEND")

The analyzer reads the legend the drawings use, and both paths follow it:

| Symbol | Reading |
| --- | --- |
| open circle + 1/2/3 ticks | single / double / triple gang switch, `way: oneWay`, gang = tick count |
| filled circle + 1/2/3 ticks | single / double / triple **two-way** switch, gang = tick count |
| circle inside a circle | `dimmer` |
| two circles side by side | `double_dimmer` |
| triangle | `light_socket` — a **load point** |
| triangle inside a square | `floor_light_socket` — a **load point** |

Load points are counted on the plan but never as a gang, never as a smart device, and never in the
BOM or the gateway capacity maths. Dimmers have their own row and their own SKU.

## Numbers audit (what each figure is actually based on)

- **RF distances** use the page's own proportions (`DrawingFile.coordinateAspect`, or the pixel
  aspect for raster pages), so a device 5 m below the gateway is 5 m, not 6.7 m on a 4:3 sheet.
  The scale itself is `zigbeeConfig.drawingScaleWidthMeters` and is printed in the PDF next to the
  coverage figure, because it is a setting, not a measurement.
- **Mesh repeaters** are only mains-powered categories (`light_switch`, `shutter_switch`,
  `ac_control`). An unclassified symbol or a gateway never repeats for others.
- **Coverage** is 0% until a coordinator exists on that page (hand-placed or read from the drawing).
- **Report status columns** come from the review state of the devices behind each row:
  `Confirmed` only when every unit is approved, otherwise `N to review`, and `—` for empty rows.
- **BOM gateway quantity** is `max(capacity needed, gateways found on the plan)` so a gateway drawn
  on the sheet is not dropped from the order.
- **Appendix** counts the devices on that drawing, not the whole floor.
- **PDF rendering** uses the bundled pdf.js worker (`pdf.worker.min.mjs?url`), not a CDN, so PDFs
  parse without any third-party request.

## Gateways read from a drawing

`gatewayDetectionsAsHubs()` in `src/utils/calculator.ts` turns every `category: 'gateway'` detection
into a coordinator at its own coordinates. `calculateZigbeeMeshStatus`, the planner advice, the wave
map and the reports all use `collectCoordinatorHubs()`, so a plan that already shows its gateway is
never reported as "0% covered, place a gateway". The report says "Gateways Found on the Plan" and
"Coordinators in Use (n placed by hand, m from the drawing)" instead of "recommended".

## The three architectures, and where each number comes from

One place sizes the infrastructure: `src/utils/installationPlan.ts` (`buildInstallationPlan`).
The summary card, the printed report and the PDF all read its totals, so they cannot disagree.

| Architecture | Picked by | What it counts |
| --- | --- | --- |
| KNX bus | Switch hardware = Mini Panel (KNX Style) | one keypad per switch position (keys = its gangs), one actuator channel per gang packed into 4/8/12-channel units, bus power supplies at 64 devices per 640 mA supply, bus cable per switch position |
| Zigbee / Thread / Matter | the protocol buttons | one module per switch, one gateway per 64 nodes (or the coverage maths, whichever is larger) |
| Wi-Fi | the protocol buttons | one module per switch, access points only: the same point is never drawn twice as a gateway |

A KNX project labels itself KNX everywhere (header badge, architecture bar, dialog, BOM,
report) and its BOM carries `PS-KNX-IP1` (bus panel + IP interface), never a Zigbee gateway.

## Known limits (as of Dec 17, 2026)

- **The offline counter is too slow to offer as a fallback.** `runLocalDrawingAnalysis` on a
  1600 px page takes over a minute in the browser, which reads as a hang. It is reachable from
  the viewer's Scan / Count; it needs the pixel sweep optimised before a drawing card can offer it.
- **Gemini free-tier quota.** The model answers "busy or over its quota" in bursts. The queue
  waits 20 s, 40 s, then 60 s, which covers the minute the quota resets on. When it still fails,
  nothing is counted and the card says so.
- **1-gang switches are not counted** by the vector reader: a single tick cannot be told apart
  from a wall line on the sheets seen so far.

## Where the gateway and the access points go

`src/utils/placementAdvisor.ts` proposes the positions itself; nothing has to be drawn on the
sheet. What it uses, and what is printed next to each point as its reason:

| Input | Where it comes from |
| --- | --- |
| Device positions | the counted switches, in the page's 0..1000 space |
| Walls | the DXF's own lines and polylines longer than 5% of the sheet, stored on the drawing as `wallSegments` |
| Loss per wall | 7 dB concrete/brick, 3 dB drywall, 4 dB open layout; the two faces of one wall merge into one crossing |
| In-wall mounting | the gateway or access point sits in a wall box: reach × 0.85 (mesh) or × 0.80 (Wi-Fi) on top of the wall-type factor |
| Mesh coverage | a path to the coordinator through mains-powered repeaters, not "some router is nearby" |

The search keeps points inside the devices' own footprint and inside the wall outline, prefers the
most devices covered, then the most margin to the furthest device, then the fewest walls crossed
(a coordinator in the middle of the flat), then the nearest on average. It adds points for the
devices the first one cannot reach, up to four per page.

**Not read:** wall thickness (a wall is one loss, not one per centimetre) and room names, so a
point can land in a bathroom or a riser; the installer slides it to the nearest corridor that keeps
the coverage. All distances come from `drawingScaleWidthMeters`, which the user sets.
