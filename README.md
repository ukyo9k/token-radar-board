# Token Launch Radar

[![make.fun bounty](https://make.fun/badge/token-radar-01.svg)](https://make.fun/bounty/token-radar-01)
[![rank](https://make.fun/badge/token-radar-01/ukyo9k/token-radar-board/rank.svg)](https://make.fun/bounty/token-radar-01)
[![reward](https://make.fun/badge/token-radar-01/ukyo9k/token-radar-board/reward.svg)](https://make.fun/bounty/token-radar-01)

A radar for protocols that **record no token** in the frozen DefiLlama snapshot:
every candidate ranked by an implied fully-diluted value, each with a concrete,
costed farm plan, in a warm dark dashboard that renders offline.

![Token Launch Radar board](screenshot.png)

## What it does

`main.ts` (Node 22, standard library only, no network) reads the sealed
snapshot, builds the board, and writes:

- `board.json` — 204 ranked rows, all 40 watchlist protocols covered
- `dashboard/` — the page (board, filters, sorting, per-protocol detail view)
  plus generated `zz-data.js` (named to sort after the hand-written source in
  the dossier, so the source reads whole before the data)
- `screenshots/` — board, detail and filtered views
- `dossier.json` — via `vendor/makefun-board.ts` `buildDossier`

The board is every protocol that records no token and is not a wrapped,
staked or bridged product of a token that already trades, an exchange, or a
bridge/liquid-staking category — the watchlist rule extended below its $50M
floor. Versioned redeploys (Foo V2) are included, flagged, and halved, since a
token may sit with the parent. Protocols whose token already trades are never
ranked; they calibrate the model and are shown separately on the page.

## The model

```
implied FDV = TVL × category multiple × momentum × age × breadth × scale
```

- **Category multiple** — median market-cap/TVL of the already-trading
  protocols in the same category, from this same snapshot, ratios winsorised
  to [0.02, 1.25] and shrunk toward the global median with weight n/(n+8), so
  one comparator cannot price a category. No trading comparators: the global
  median applies.
- **Momentum** — 7-day TVL change clamped at ±25%, damped to ±20%;
  unreported change takes a 3% cut.
- **Age** — years tracked since listing with no token recorded, capped at
  three: 0.85× rising to 1.15×.
- **Breadth** — +2% per extra chain, capped at +20%.
- **Scale** — above the $50M floor, value scales sublinearly
  ((floor/TVL)^0.10, floored at 0.62): marginal TVL is rented or curated,
  not owned.
- **Signal strength** (0–100) blends size, momentum, age and breadth — how
  loud the blip is, separate from what it is worth.

Every input is a snapshot figure; nothing is hardcoded by name. "Records no
token" is DefiLlama's record, not proof none exists, and implied value is
this board's claim if the record stayed as it is — not a prediction that a
token will launch.

## Farm plans

Each row carries five steps shaped by category (DEX, lending, curator vault,
RWA, chain, …), sized by TVL tier, with gas language for its primary chain:
wallet setup, a core position with a dollar range, a weekly rhythm over
8–12 weeks, a breadth move, and tracking/protection. One wallet, real usage,
months not days.

## Run it

```sh
mkdir -p out
MAKEFUN_OUTPUT_DIR=out node main.ts --input ../input/snapshot.json
open out/dashboard/index.html
```

Defaults are `/input/snapshot.json` and `/output` for the grader. Output is
deterministic: two runs write byte-identical files. Deep links work through
the hash, e.g. `index.html#detail=veda&seg=watchlist&cat=Lending`.

## License

MIT — see [LICENSE](LICENSE).
