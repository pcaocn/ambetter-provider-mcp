# Test A — Plan Filtering Correctness

Target: `87226TX0060015` (Streamlined VALUE Silver), year 2027, member variant `87226TX0060015-06`.
All 35 A cases **PASS** (see `test-matrix.csv` for per-case detail). Ground truth = original
`plans[]` extracted from the 30 downloaded source shards (`reference-records.json`).

## Source-data facts discovered (verified in DB)

- Target HIOS appears **only** with `years=[2027]` — 4,923 plan rows / 4,922 distinct NPIs.
  There is no "same HIOS, different year only" provider in this dataset.
- Every provider listing `87226TX0060009` (Focused VALUE Silver) for 2027 **also** lists the
  target HIOS for 2027 (both sets = 4,922 NPIs). "Other-HIOS-only" providers do not exist here.
- All other tested plan entries carry multi-year arrays (e.g. `[2026,2027]`) and merge
  correctly when a source record splits a plan across entries.

## Cases

| Group | Query | Expected (from source) | Actual | Result |
|---|---|---|---|---|
| A1 ×5 providers | target HIOS + 2027 (geo) | found iff source lists target/[2027] **and** min centroid ≤30mi | matches expectation for all 5 (3 inside 30mi found; 2 buffer-only correctly excluded at radius 30) | PASS |
| A1 ×5 | target HIOS + **2026** | excluded (source years are [2027]) | total_count=0 for all 5 | PASS |
| A1 ×5 | target HIOS, no year | same inclusion as 2027 query | identical results to 2027 queries | PASS |
| A1 ×5 | `get_provider` with `87226TX0060015-06` + 2027 | `listed_for_plan`, `hios_plan_id_match=true` | all 5 correct | PASS |
| A3 ×3 providers | other HIOS `87226TX0060009` + 2027 | found (co-listed records) | found for the 2 within 30mi; third is buffer-only (excluded by distance, plan-independent) | PASS |
| A3 ×3 | other HIOS + **2025** | excluded (source years [2026,2027]-type arrays) | total_count=0 for all 3 | PASS |
| — | nonexistent HIOS `87226TX0060099` + 2027 | excluded | 0 | PASS |
| A5 ×5 facilities | target HIOS + 2027 (geo) | found iff source lists it and within 30mi | 5/5 found | PASS |
| A6 ×3 facilities | target HIOS + 2027 (facilities w/o target in source) | excluded | 0 for all 3 | PASS |

## Correctness checks verified

- **Exact HIOS + exact year:** matching uses the bare HIOS ID and integer year membership
  (`json_each(years_json)` value equality / `Array.includes` in legacy path) — no substring
  matching on IDs or years (wrong-year queries return 0 even though the HIOS matches).
- **Multiple plans:** source↔DB plan sets are identical for all 33 extracted records
  (normalized by HIOS+tier with years unioned); co-listed plans (target + other) match
  their own queries independently.
- **Provider/facility consistency:** identical semantics on both tables (same query
  construction, separate plan tables).
- **Missing data safety:** records without the plan (A6) are excluded; records with no
  requested plan return `not_evaluated`, never an implied match.

## A4 — Exact variant disclaimer (inspected in live responses)

Every plan-bearing response distinguishes the three concepts explicitly:

```json
"plan_participation": {
  "status": "listed_for_plan",
  "basis_plan_hios": "87226TX0060015",
  "hios_plan_id_match": true,
  "requested_member_variant": "87226TX0060015-06",
  "requested_variant_suffix": "06",
  "exact_member_variant_verified": false,
  "variant_note": "The provider source stores bare HIOS plan IDs only; the member-facing variant suffix is stripped for matching and the exact variant cannot be verified from this source."
}
```

`exact_member_variant_verified` is `false` in **every** observed response (search and
`get_provider`, match and non-match alike). The `-06` variant is never claimed as verified.
