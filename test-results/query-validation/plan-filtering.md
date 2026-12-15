# Test A — Plan Filtering Correctness (redo)

Target: `87226TX0060015` (Streamlined VALUE Silver), year 2027, member variant `87226TX0060015-06`.
All 35 A cases **PASS** (see REPORT.md §5A and `test-matrix.csv`). Ground truth = original
`plans[]` extracted from the 30 downloaded source shards (`reference-records.json`).

## Source-data facts discovered (verified in DB)

- Target HIOS appears **only** with `years=[2027]` — 4,923 plan rows / 4,922 distinct NPIs.
  There is no "same HIOS, different year only" provider in this dataset.
- Every provider listing `87226TX0060009` (Focused VALUE Silver) for 2027 **also** lists the
  target HIOS for 2027 (both sets = 4,922 NPIs). "Other-HIOS-only" providers do not exist here.
- All other tested plan entries carry multi-year arrays (e.g. `[2026,2027]`) and merge
  correctly when a source record splits a plan across entries.

## Records exercised

- Target-2027 providers (5): Tia Raymond `1013979871` (Pediatric Cardiology, Dallas) ·
  Francis Oramalu `1003889478` (Family Medicine, McKinney) · Iresh Kumar `1003813239`
  (Pediatrics, Frisco) · Aaron Ip `1003030776` (Dentist, Grand Prairie — buffer zone) ·
  Kasey Warren `1003001298` (Optometrist, Sanger — buffer zone).
- Other-HIOS providers (3): Warren (above) · Uma Pakkivenkata `1003003609` ·
  Dione Giles `1003006545`.
- Multi-plan records (fidelity-verified): Sreekanth Emani `1922196096` (416 plan entries) ·
  Mark Cutler `1396724662` (379) · Sagar Patel `1568808764` (347) — source↔DB plan sets identical.
- Target facilities (5): JEFFERSON DENTAL CARE `1003017096` · TEXAS DENTAL PROFESSIONAL
  `1003037243` · Pediatric Home Healthcare `1003108721` · North Texas Therapy `1003137167` ·
  CAVITY CRUSADER `1003141599`.
- Facilities without target (3): Spine Time PA `1003005646` · Jaspaul Bhangoo MD PA
  `1003018516` · ADVANCED KIDNEY CARE OF `1003042177`.

## Results summary

| Group | Query | Expected (from source) | Actual | Result |
|---|---|---|---|---|
| A1 ×5 providers | target HIOS + 2027 (geo) | found iff source lists target/[2027] **and** min centroid ≤30mi | 3 inside 30mi found; 2 buffer-only correctly excluded | PASS |
| A1 ×5 | target HIOS + **2026** | excluded (source years are [2027]) | total_count=0 for all 5 | PASS |
| A1 ×5 | target HIOS, no year | same inclusion as 2027 query | identical results to 2027 queries | PASS |
| A1 ×5 | `get_provider` with `87226TX0060015-06` + 2027 | `listed_for_plan`, `exact_member_variant_verified=false` | all 5 correct (incl. buffer-zone records found via DB lookup) | PASS |
| A3 ×3 providers | other HIOS `87226TX0060009` + 2027 | found (co-listed records, distance permitting) | 2 found; 1 buffer-only excluded by distance | PASS |
| A3 ×3 | other HIOS + **2025** | excluded | 0 for all 3 | PASS |
| — | nonexistent HIOS `87226TX0060099` + 2027 | excluded | 0 | PASS |
| A5 ×5 facilities | target HIOS + 2027 (geo) | found iff source lists it and within 30mi | 5/5 found | PASS |
| A6 ×3 facilities | target HIOS + 2027 (facilities w/o target in source) | excluded | 0 for all 3 | PASS |

## Correctness checks verified

- **Exact HIOS + exact year:** matching uses the bare HIOS ID and integer year membership
  (`json_each(years_json)` value equality / `Array.includes` in legacy path) — no substring
  matching on IDs or years (wrong-year queries return 0 even though the HIOS matches).
- **Multiple plans:** source↔DB plan sets are identical for all 33 extracted records
  (normalized by HIOS+tier with years unioned); co-listed plans (target + other) match
  their own queries independently; large multi-plan records (347–416 entries) intact.
- **Provider/facility consistency:** identical semantics on both tables (same query
  construction, separate plan tables).
- **Missing data safety:** records without the plan (A6) are excluded; records with no
  requested plan return `not_evaluated`, never an implied match.

## Variant disclaimer (inspected in live responses)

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
