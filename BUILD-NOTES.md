# token-radar-01 — Build Notes

Entry for the make.fun bounty **"Build the best token launch radar"** ($1,325 total;
1st $1,000, 2nd–5th $50, 6th–10th $25; closes 2026-12-14T10:00Z).

## How to run

```sh
cd entry
MAKEFUN_OUTPUT_DIR=/path/to/out node main.ts --input ../kit/token-radar-01-kit/input/snapshot.json
```

- Node 22, standard library only, no network. `main.ts` is erasable TypeScript
  (no enums, no parameter properties, no namespaces), so Node runs it directly.
- `--input` defaults to `/input/snapshot.json` (the kit's sandbox path); pass the local
  snapshot path as above.
- `MAKEFUN_OUTPUT_DIR` defaults to `/output`.
- Exit code 0 only when everything is written, including `dossier.json`; it exits 1
  with a plain message if `screenshots/` holds fewer than 3 images.

What it does, in order: read the snapshot + `data/board-draft.json` (the draft is used
for **annotations only** — token_status, verification_note, the excluded-early list);
recompute every category median, implied value and farm step from the snapshot's own
figures; cross-check the recomputation against the draft (implied value, rank, status
and farm steps exact on all 190 rows; model detail within 0.00011) and refuse to
write a board that disagrees; write `board.json`, `dashboard/data.js`, copy
`dashboard/` + `screenshots/` to the output, then write `dossier.json` with the
vendored `buildDossier`.

## What was produced

`entry/` (the hand-in sources):

| Path | What it is |
| --- | --- |
| `main.ts` | The program (~40 KB). Reads snapshot + draft, recomputes, gate-checks, writes the outputs. |
| `vendor/makefun-board.ts` | Vendored verbatim from the kit starter (types, farm-plan generator, gate, `buildDossier`). |
| `data/board-draft.json` | Copy of the verified 190-row draft (`../data/board-draft.json`). |
| `dashboard/index.html`, `app.css`, `app.js`, `data.js` | The dashboard, built by main.ts from `dashboard/` sources + generated `data.js`. |
| `screenshots/1-board.png`, `2-detail.png`, `3-filtered.png` | 1440×900 PNGs, taken with `../shot.mjs` (CDP helper, no deps) against the built dashboard. |
| `LICENSE` | MIT, from the kit starter. |
| `out/` | A build of the above (board.json, dashboard/, screenshots/, dossier.json). |

`out/` contents (final build, 2026-11-25):

- `board.json` — 190 rows, 285,543 bytes. Rank 1 Steakhouse Financial $285,927,904;
  bottom 10 rows are the demoted already-launched names at $1.
- `dashboard/` — 4 files, 82,692 bytes total: `index.html` (445 B), `app.css` (8,904 B),
  `app.js` (30,135 B), `data.js` (43,208 B).
- `screenshots/` — 3 PNGs, 151,068 / 219,776 / 148,367 bytes.
- `dossier.json` — 760,047 bytes (limit 1.5 MiB).

## The model (radar-2)

`implied = TVL × category multiple × growth × maturity`, computed from the snapshot's
own figures, no name special-cased:

- **Category multiple** = median mcap/TVL of that category's live-token protocols in the
  snapshot (mcap present, TVL ≥ $10M, mcap < $5B). Categories with fewer than 4 samples
  fall back to the global median 0.1315. Used multiples: Lending 0.1324, Dexs 0.3424,
  RWA 0.2398, Basis Trading 0.2571, Yield 0.0398, Yield Aggregator 0.1510; everything
  else 0.1315.
- **Growth** = 1 + clamp(change_7d, −60, 120)/100 × 0.5 (null → 0).
- **Maturity** = 0.6 + min(age_days, 1095)/1095 × 0.4 (listed_at null → 365 days).
- Protocols whose token already trades are **demoted to $1** at the bottom of the board
  (rank 181–190) with their model-implied value kept in `model_implied_value_usd` and
  the token named in the row; the detail view shows the post-launch farm plan instead
  of pretending the launch is still ahead.

## Rule compliance (gate, 7 checks — all verified 2026-11-25)

1. **dashboard_files** — index.html + 1 CSS + 1 JS, 4 files / 82,692 B (limits 400 files /
   4 MiB). No `http://` or `https://` anywhere in dashboard files (the data.js source
   string is a plain label, no URL).
2. **board_file** — 190 rows (100–4,000), 285,543 B (≤ 8 MiB); every slug exists in the
   snapshot, names non-empty, ranks positive ints, implied values positive ints ≤ 1e14.
3. **sorted_by_value** — ranks 1–190 exactly once each; implied values non-increasing
   ($285,927,904 → $1); not all equal.
4. **coverage** — all 40 watchlist slugs present.
5. **farm_steps** — 6 steps per row, each 20–600 chars.
6. **screenshots** — 3 PNGs, each 1440×900 (long side ≤ 1440, short side ≥ 800),
   each ≤ 512 KiB.
7. **dossier_matches** — `dossier.json` is byte-identical to a fresh
   `buildDossier('/output', {text_max_bytes: 65536})` run on the same output
   (re-verified after the final build).

Plus: two runs to different output dirs produce byte-identical output
(`diff -r` clean); an independent Python diff of `out/board.json` against
`data/board-draft.json` shows **zero field differences** on all 190 rows.

One known, by-design consequence of the dossier text cap: the dashboard sources total
82,692 B > 65,536 B, so the dossier text carries all of `app.css` and `app.js` and the
first 104 of 190 `data.js` rows, then cuts with an honest note
("[112 of this file's 222 lines not shown.] [Cut at 65536 bytes: 1 file and 17651
bytes left out.]"). `index.html` falls after `data.js` in path order and is the file
left out. The full dashboard is still in the output; only the dossier text is cut.

## The dashboard

- Board view: all 190 rows, sortable (Rank / TVL / 7d / Age / Implied value), with
  search, category filter and token-status filter, plus a Board / Live-token tab
  (24 live-token protocols set aside, shown with their market caps, not scored).
- Detail view per protocol (click a row, or `#p=<slug>`): full model breakdown, the
  verification note, the farm plan, and a recompute check — the page recomputes the
  row from the multipliers it carries and says whether it matches board.json.
  The multipliers in `data.js` are stored at 10 significant digits so that recompute
  matches to the dollar; the equation shows them trimmed to 4 decimals.
- Filtered view (`#status=2`): the 10 already-trading rows. Bars are scaled to the
  board's own maximum, so a $1 row is a sliver, not a full bar.

## Bugs found and fixed while building

1. **Hash navigation doesn't reload the page.** The page reads its hash once at load,
   so navigating `index.html` → `index.html#p=…` is a same-document navigation and
   the detail dialog never opens. The screenshot helper now goes through `about:blank`
   first, and `app.js` also listens for `hashchange`.
2. **Four-decimal rounding drifted the recompute.** The detail view recomputed
   $286.0M for a $285.9M row because it used 4-decimal multipliers. Fixed by storing
   10 significant digits in `data.js` (board.json keeps the 4-decimal display values).
3. **Multiply-then-round is not Python's round().** `roundHalfEven(x * 10000) / 10000`
   flipped the last digit on two rows (arrakis-modular, rocksolid-network) because the
   product itself rounds to the nearest double and erases the hair above/below a .5
   boundary. `roundTo` now uses `Number(x.toFixed(4))`, which rounds on the exact
   decimal expansion like Python does. After this fix the board matches the draft
   exactly on every field.

## Screenshot pipeline (for reproducibility)

`/opt/meta-chromium/chrome` needs a WebGL domain policy file at startup:
`/tmp/webgl-policy.txt` (lines `hatch-webgl-allowed-domains-v1` and `example.com`),
passed as `--hatch-webgl-allowed-domains-file=/tmp/webgl-policy.txt
--hatch-webgl-allowed-domains-sha256=<sha256 of that file>`. Run headed under
`Xvfb :99 -screen 0 1440x900x24` with `--remote-debugging-port=9222`
(`--headless=new` renders nothing in this build). `../shot.mjs` drives it over CDP
(plain Node WebSocket, no deps), sets 1440×900, navigates via `about:blank` first,
waits for load + a delay, captures PNG. Use `file://` URLs — `http://127.0.0.1` is
blocked by Chrome's Local Network Access checks. Note `/tmp` is cleared between
sessions: the policy file, the Chrome profile and the Xvfb/Chrome processes do not
survive; recreate them before re-shooting.

## Still unverified (do not present as settled)

- **BisonFi** — token status unverified; it sits in the board on its snapshot record
  only, like the other unverified rows.
- **146 rows are snapshot-only.** Their "no token" status was judged from the snapshot
  record (no token fields) and the verification notes in the draft, not from a live
  check of each project. 33 rows were verified no-token against outside sources in
  the second verification round; the rest carry the `pre-token-unverified` status
  and the dashboard says so in the header counts.
- **Snapshot vs live TVL drift.** The snapshot is 2026-11-14; live TVL has moved since
  (e.g. Tydro $111.3M in the snapshot vs $393.2M live). The board scores the snapshot,
  as the rules require.
- **Curator TVL double-counting.** Curator protocols (Steakhouse, Sentora, Gauntlet,
  Veda, …) run vaults on top of Morpho/Kamino; their TVL overlaps the underlying
  vaults'. The board notes this in the verification note; it does not de-duplicate.
- **Four business lines are not pure protocols** (Galaxy Curation, Armitage by
  Wintermute, Keyrock, Figure Markets) — flagged in the draft meta, kept on the board
  with their snapshot figures.
- 8 early names were excluded entirely (bitfi-basis, theo-network-thusd, avant-avusd,
  3jane-lending, xrpl-dex, xion-finance, abstract, tempo-stablecoin-dex); reasons in
  `../data/board-rebuild-notes.md` and the draft meta.

## Not done (deliberately)

- The kit CLI (`cli/makefun.mjs`) was never run, no repository was created, nothing
  was submitted, no money was spent. Submission is a separate step for the user.
