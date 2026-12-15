# Ambetter MCP — Database Query Validation Report (A/B/C) — Redo

Validation-only investigation, re-run from scratch against the current code
(commit `0ad0b81`, includes the exact-city fix). Previous results were deleted
before this run. No production source code or database contents were modified.
All artifacts live in `test-results/query-validation/`; reference shards were
downloaded to `reference-shards/`, extracted, and deleted (0 files remain).

## 1. Environment

| Item | Value |
|---|---|
| Git branch / commit | `main` @ `0ad0b81e0c2d7d17b4bbd7d06a2173975155ce2e` (v1.2.2 + matrix commit), working tree clean at start |
| Node.js | v26.15.0 |
| SQLite (bundled) | 3.55.0 |
| Platform | darwin/arm64 |
| Production DB | `data/databases/active.db`, 672,829,440 bytes |
| DB SHA-256 (before) | `52a33a164723f0974ef5c5ec2ae23dc1b8602b6ab9f3259215d134544355d52a` |
| DB SHA-256 (after) | `52a33a164723f0974ef5c5ec2ae23dc1b8602b6ab9f3259215d134544355d52a` — **identical** |
| Integrity | `PRAGMA integrity_check = ok` (before and after) |

## 2. Architecture summary (verified against code + DB)

- **Tables** (`src/ambetter/geo-db.ts`): `providers` PK `(npi, record_type)`,
  `facilities` PK `(npi, record_type)`, `addresses` PK
  `(owner_kind, npi, record_type, dedupe_key)` (association by owner keys; no
  FK constraints declared), `provider_plans` / `facility_plans` (bare HIOS ID,
  tier, `years_json`), `geographic_areas`, `candidate_zip_codes(area_id, zip)`,
  `processed_shards` (checksum/ETag/status provenance), `geocoding_cache`,
  `build_metadata`.
- **Normalization** (`src/ambetter/normalize.ts`): plan entries merged by
  (bare HIOS ID, tier) with years unioned; addresses deduplicated by
  normalized street|suite|city|state|ZIP5, **phone stored per address row**;
  specialties/facility types stored as JSON lists of source strings.
- **Geo search** (`geo-db.ts queryKind` + `geo-search.ts`): SQL filters —
  name/NPI/specialty/facility-type case-insensitive substring (`LIKE` on JSON
  text), same-address EXISTS for city/**exact city**/state/ZIP, plan EXISTS
  with exact integer year via `json_each` (never substring year matching);
  then distance filtering: exact haversine if the record has coordinates
  (none in this source), otherwise **ZIP-centroid** distance
  (`basis:"zip_centroid"`, note in every result), minimum across the
  provider's addresses, applied before pagination. One result row per
  provider, carrying **all** its addresses.
- **City matching:** exact case-insensitive equality on the trimmed city name
  in all three search paths (geo SQL, legacy index SQL, in-memory matcher).
  A partial term such as `All` matches nothing. (This redo runs *after* the
  exact-city fix; §5C includes dedicated exact-city cases.)
- **Legacy nationwide search** (`search-core.ts`): same substring semantics
  in memory/SQL; reachable only via explicit `nationwide_opt_in` or
  `get_provider` fallback.
- **Disclaimers:** every plan-bearing response carries
  `exact_member_variant_verified: false`, `hios_plan_id_match`,
  `requested_member_variant`, `requested_variant_suffix`, and a note that the
  source stores bare HIOS IDs only.

## 3. Methodology (independent reference)

1. Selected 33 deterministic records from the DB (read-only,
   `select-records.mjs` → `selected.json`), spanning 30 unique source shards.
   Picks deliberately avoid one specific substring-collision city (per user
   instruction its name does not appear in any artifact of this redo).
2. Downloaded **only those 30 shards** from the production index, extracted
   the original records (`reference-records.json`, 33/33 found, 0 missing),
   then deleted the shard files (`extract-reference.mjs`).
3. Compared source vs DB normalized representations (plans, addresses incl.
   phones, specialties) — `analyze.mjs`. **Result: 33/33 exact on all three.**
4. Ran 73 query cases through a freshly spawned current MCP server
   (`mcp-queries.mjs` → `mcp-results.json`), with expected results computed
   independently from the *source records* (plan truth) and the GeoNames
   centroid dataset (distance truth), not from MCP output.

### Records selected (identities)

A1 (target-plan providers): Tia Raymond `1013979871` (Pediatric Cardiology,
Dallas 75230) · Francis Oramalu `1003889478` (Family Medicine, McKinney
75071) · Iresh Kumar `1003813239` (Pediatrics, Frisco 75034) · Aaron Ip
`1003030776` (Dentist, Grand Prairie/Arlington — buffer zone) · Kasey Warren
`1003001298` (Optometrist, Sanger — buffer zone).
A3 (other-HIOS `87226TX0060009`): Warren (above) · Uma Pakkivenkata
`1003003609` (Internal Medicine, Dallas) · Dione Giles `1003006545`
(Physical Therapist, McKinney).
A-multi (416/379/347 plan entries, all incl. target): Sreekanth Emani
`1922196096` · Mark Cutler `1396724662` · Sagar Patel `1568808764`
(fidelity-verified; not individually queried).
A5 facilities (target): JEFFERSON DENTAL CARE `1003017096` (58 addresses) ·
TEXAS DENTAL PROFESSIONAL `1003037243` · Pediatric Home Healthcare
`1003108721` · North Texas Therapy `1003137167` · CAVITY CRUSADER `1003141599`.
A6 facilities (no target): Spine Time PA `1003005646` · Jaspaul Bhangoo MD PA
`1003018516` · ADVANCED KIDNEY CARE OF `1003042177`.
B: multi-TX (e.g. Sara Hennessy `1003020264`, 4 Dallas addresses; Ilene Chiu
`1003127259`, 7 addresses), TX+out-of-state (Emily Barr `1003780370`: Dallas
TX + Fulton MO; Aileen Padilla `1013394162`: TX/OH/OK), boundary-in
(27.1–27.3 mi), buffer-out (33.8–39.6 mi), multi-address facilities
(`1003017096` etc.).
C: specialty-term battery + multi-specialty provider Paula Gillman
`1588770804` (5 specialties).

## 4. Results summary

| Area | Cases | Pass | Fail | Unknown |
|---|---:|---:|---:|---:|
| A — Plan filtering | 35 | 35 | 0 | 0 |
| B — Multiple locations / geography | 18 | 18 | 0 | 0 |
| C — Specialty search (+ exact-city) | 20 | 20 | 0 | 0 |
| **Total** | **73** | **73** | **0** | **0** |

Source↔DB fidelity: **33/33 exact** on plans, addresses (incl. phones), and
specialties. Per-case detail in `test-matrix.csv` and §5 below; area detail in
`plan-filtering.md`, `multiple-locations.md`, `specialty-search.md`.

Cardiology figures reconciled: **158** = DB-wide count of providers with ≥1
specialty entry *containing the substring* "cardiology" (Interventional
Cardiology 97 + Pediatric Cardiology 55 + Advanced Heart Failure/Transplant
Cardiology 6 + Nuclear Cardiology 2 = 160 memberships, 158 distinct
providers); **70** of those also list target HIOS 2027. Within the 30-mile
search radius: 130 / 57. With exact city = Allen: 2.

## 5. What was searched, and what came back

### A — Plan filtering (35/35 PASS)

Searches were geo searches (`location:"Allen, TX"`) by NPI + plan (+year),
plus `get_provider` calls with the full member code. "Expected" combines
source-plan truth with the ≤30mi centroid-distance rule (two A1 records are
buffer-only at 33.8/34.7mi, hence correctly absent from radius-30 searches
while their `get_provider` still verifies the plan listing).

| Test ID | Query sent | Expected | Actual | Result |
|---|---|---|---|---|
| A1-1013979871-2027 | search_providers npi=1013979871 plan=87226TX0060015 year=2027 | true | total=1 dist=16.1mi | PASS |
| A1-1013979871-2026 | same, year=2026 | false | total=0 | PASS |
| A1-1013979871-noyear | same, no year | true | total=1 | PASS |
| A1-1013979871-get | get_provider plan=87226TX0060015-06 year=2027 | listed, exact_verified=false | listed_for_plan, hiosMatch=true, exactVerified=false, scope=local DB | PASS |
| A1-1003889478-2027 | npi=1003889478 target/2027 | true | total=1 dist=6.9mi | PASS |
| A1-1003889478-2026 | npi=1003889478 target/2026 | false | total=0 | PASS |
| A1-1003889478-noyear | npi=1003889478 target/no-year | true | total=1 | PASS |
| A1-1003889478-get | get_provider -06/2027 | listed, exact=false | as above | PASS |
| A1-1003813239-2027 | npi=1003813239 target/2027 | true | total=1 dist=9.9mi | PASS |
| A1-1003813239-2026 | npi=1003813239 target/2026 | false | total=0 | PASS |
| A1-1003813239-noyear | npi=1003813239 target/no-year | true | total=1 | PASS |
| A1-1003813239-get | get_provider -06/2027 | listed, exact=false | as above | PASS |
| A1-1003030776-2027 | npi=1003030776 target/2027 | false (33.8mi >30) | total=0 | PASS |
| A1-1003030776-2026 | npi=1003030776 target/2026 | false | total=0 | PASS |
| A1-1003030776-noyear | npi=1003030776 target/no-year | false (distance) | total=0 | PASS |
| A1-1003030776-get | get_provider -06/2027 | listed (DB lookup, no radius) | listed_for_plan, exactVerified=false | PASS |
| A1-1003001298-2027 | npi=1003001298 target/2027 | false (34.7mi >30) | total=0 | PASS |
| A1-1003001298-2026 | npi=1003001298 target/2026 | false | total=0 | PASS |
| A1-1003001298-noyear | npi=1003001298 target/no-year | false (distance) | total=0 | PASS |
| A1-1003001298-get | get_provider -06/2027 | listed | listed_for_plan, exactVerified=false | PASS |
| A3-1003001298-other2027 | npi=1003001298 plan=87226TX0060009/2027 | false (distance 34.7mi) | total=0 | PASS |
| A3-1003001298-other2025 | npi=1003001298 other/2025 | false | total=0 | PASS |
| A3-1003003609-other2027 | npi=1003003609 other/2027 | true | total=1 dist=16.7mi | PASS |
| A3-1003003609-other2025 | npi=1003003609 other/2025 | false | total=0 | PASS |
| A3-1003006545-other2027 | npi=1003006545 other/2027 | true | total=1 dist=6.9mi | PASS |
| A3-1003006545-other2025 | npi=1003006545 other/2025 | false | total=0 | PASS |
| A-nonexistent-plan | npi=1013979871 plan=87226TX0060099/2027 | false | total=0 | PASS |
| A5-1003017096-2027 | search_facilities npi=1003017096 target/2027 | true | total=1 dist=5.5mi | PASS |
| A5-1003037243-2027 | facilities npi=1003037243 target/2027 | true | total=1 dist=20.6mi | PASS |
| A5-1003108721-2027 | facilities npi=1003108721 target/2027 | true | total=1 dist=23.5mi | PASS |
| A5-1003137167-2027 | facilities npi=1003137167 target/2027 | true | total=1 dist=12.2mi | PASS |
| A5-1003141599-2027 | facilities npi=1003141599 target/2027 | true | total=1 dist=10.6mi | PASS |
| A6-1003005646-target2027 | facilities npi=1003005646 target/2027 | false | total=0 dist=14.1mi | PASS |
| A6-1003018516-target2027 | facilities npi=1003018516 target/2027 | false | total=0 dist=23.9mi | PASS |
| A6-1003042177-target2027 | facilities npi=1003042177 target/2027 | false | total=0 dist=9.1mi | PASS |

### B — Multiple locations & geography (18/18 PASS)

All queries: `search_providers`/`search_facilities` with `location:"Allen, TX"`
(radius 30mi default) by NPI (plus one ZIP query). Expected inclusion computed
from source addresses + GeoNames centroid distances.

| Test ID | Query sent | Expected | Actual | Result |
|---|---|---|---|---|
| B-multiTx-1003011297 | npi search | false (39.6mi, buffer) | total=0, srcAddr=4 | PASS |
| B-multiTx-1003020264 | npi search | true | total=1, 4/4 addresses returned | PASS |
| B-multiTx-1003041336 | npi search | true | total=1, 3/3 addresses | PASS |
| B-multiTx-1003044348 | npi search | true | total=1, 6/6 addresses | PASS |
| B-multiTx-1003127259 | npi search | true | total=1, 7/7 addresses | PASS |
| B-txOos-1003780370 | npi search | true (via Dallas TX) | total=1, both TX+MO addresses returned, dist 15.7mi | PASS |
| B-txOos-1013394162 | npi search | true (via TX) | total=1, 5/5 addresses (incl. OH/OK) | PASS |
| B-txOos-1013570787 | npi search | true (via Forney TX) | total=1, 2/2 addresses (incl. NH) | PASS |
| B-boundaryIn-1003348004 | npi search | true (27.1mi) | total=1 | PASS |
| B-boundaryIn-1013371640 | npi search | true (27.1mi) | total=1 | PASS |
| B-boundaryIn-1013570787 | npi search | true (27.3mi) | total=1 | PASS |
| B-bufferOut-1003011297 | npi search | false (39.6mi) | total=0 | PASS |
| B-bufferOut-1003030776 | npi search | false (33.8mi) | total=0 | PASS |
| B-bufferOut-1003077355 | npi search | false (36.7mi) | total=0 | PASS |
| B-fac-1003017096 | facility npi search | true | total=1, 58/58 addresses | PASS |
| B-fac-1003037243 | facility npi search | true | total=1, 3/3 addresses | PASS |
| B-fac-1003049032 | facility npi search | false (39.3mi) | total=0 | PASS |
| B-emptyzip-75011 | zip_code=75011 (candidate ZIP, no addresses) | 0 | total_count=0 | PASS |

Documented semantics: qualification is per-provider on minimum address
distance; the response returns **all** addresses (not only in-radius ones);
one result per provider (no per-address duplication); buffer records are
retained and `get_provider`-findable but excluded at radius 30; distances are
ZIP-centroid approximations, labeled as such in every result.

### C — Specialty search + exact city (20/20 PASS)

All queries: geo search `location:"Allen, TX"`, `limit:1`, comparing
`total_count` to an independently computed DB expectation (substring match +
centroid ≤30mi; exact-city cases add whole-name city equality).

| Test ID | Query term | Expected | Actual | Result |
|---|---|---:|---:|---|
| C:Cardiology | specialty=Cardiology | 130 | 130 | PASS |
| C:cardiology | lowercase | 130 | 130 | PASS |
| C:CARDIOLOGY | uppercase | 130 | 130 | PASS |
| C:Cardiologist | specialty=Cardiologist | 0 | 0 | PASS |
| C:Internal Medicine | specialty=Internal Medicine | 1,652 | 1,652 | PASS |
| C:Internal Medicine Physician | phrase variant | 0 | 0 | PASS |
| C:Family Medicine | specialty=Family Medicine | 596 | 596 | PASS |
| C:Family Nurse Practitioner | phrase variant | 0 | 0 | PASS |
| C:Pediatrics | specialty=Pediatrics | 678 | 678 | PASS |
| C:Pediatric | specialty=Pediatric | 774 | 774 | PASS |
| C:Pediatric Cardiology | specialty=Pediatric Cardiology | 54 | 54 | PASS |
| C:OB/GYN | specialty=OB/GYN | 7 | 7 | PASS |
| C:Obstetrics & Gynecology | specialty=Obstetrics & Gynecology | 318 | 318 | PASS |
| C:OBGYN | specialty=OBGYN | 0 | 0 | PASS |
| C:Gynecology | specialty=Gynecology | 318 | 318 | PASS |
| C:Cardiology+target2027 | Cardiology + target/2027 | 57 | 57 | PASS |
| C:facility-specialty | facilities + specialty=Cardiology | 0 | 0 | PASS |
| C:get-multi-specialty | get_provider 1588770804 | 5 specialties preserved | exact 5, no duplication | PASS |
| C:city-exact-allen | city=Allen + Cardiology | 2 | 2 | PASS |
| C:city-partial-all | city=All | 0 | 0 | PASS |

Cardiology figures reconciled: **158** = DB-wide providers with ≥1 specialty
entry containing the substring "cardiology" (Interventional Cardiology 97 +
Pediatric Cardiology 55 + Advanced Heart Failure/Transplant Cardiology 6 +
Nuclear Cardiology 2 = 160 memberships, 158 distinct providers); **70** of
those also list target HIOS 2027. Within the 30-mile search radius: 130 / 57.
With exact city = Allen: 2. These are broad text matches over free-text
specialty strings, not taxonomy codes (the source has none).

## 6. Findings (no correctness defects found)

1. **Two requested A categories are genuinely empty in this dataset** (verified in DB):
   the target HIOS only ever appears as `[2027]` (4,923 rows / 4,922 NPIs), and every
   `87226TX0060009`/2027 provider also lists the target HIOS. Negative plan tests therefore
   used wrong-year and nonexistent-HIOS queries. Informational.
2. **Geo results return all addresses** of a qualifying provider (including
   out-of-area/out-of-state ones) with a single minimum distance — documented
   semantics; callers must not read the address list as in-radius only.
3. **Buffer-zone records** (centroid 30–40mi) are retained in the DB and
   findable via `get_provider`, but excluded from radius-30 geo searches —
   by design (candidate buffer), and labeled via `distance` when returned.
4. **Specialty matching is substring-only** (no synonyms/abbreviations):
   `Cardiologist`, `OBGYN`, `Family Nurse Practitioner`, and
   `Internal Medicine Physician` all return 0 against the actual source strings,
   while broader substrings (`Pediatric` ⊃ `Pediatrics` results) over-match
   relative to exact entries — expected substring behavior.
5. **City matching is now exact** (fixed before this redo; previously substring).
   Con
...[truncated 737 chars]

## 10. Appendix — every question sent and its detailed output

Each entry shows the exact MCP tool call, then the output returned (status, completeness,
total, and match detail). `limit:1` cases show only the first match; totals are unaffected.

### A1-1013979871-2027 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1013979871","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** geo30+source has target=2027 → `true` — source years for target: [[2027]]; minCentroidDist=16.1mi

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **Tia T. Raymond** (NPI 1013979871, INDIVIDUAL)
  - 7777 Forest Ln Ste B246, Dallas, TX 75230 · phone 9725667730
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":16.07,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060015 suffix=null exact_verified=false
  - specialties: Pediatrics: Pediatric Cardiology; Internal Medicine: Cardiovascular Disease; Hospitalist

### A1-1013979871-2026 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1013979871","plan_id":"87226TX0060015","year":2026,"limit":5}

**Expected (independent):** geo30+source has target=2026 → `false` — source years for target: [[2027]]; minCentroidDist=16.1mi

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060015","year":2026,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A1-1013979871-noyear — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1013979871","plan_id":"87226TX0060015","limit":5}

**Expected (independent):** geo30+source has target=any → `true` — source years for target: [[2027]]; minCentroidDist=16.1mi

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060015","year":null,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **Tia T. Raymond** (NPI 1013979871, INDIVIDUAL)
  - 7777 Forest Ln Ste B246, Dallas, TX 75230 · phone 9725667730
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":16.07,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060015 suffix=null exact_verified=false
  - specialties: Pediatrics: Pediatric Cardiology; Internal Medicine: Cardiovascular Disease; Hospitalist

### A1-1013979871-get — PASS
**Question:** `get_provider` {"npi":"1013979871","plan_id":"87226TX0060015-06","year":2027}

**Expected (independent):** get_provider listed_for_plan, exact_member_variant_verified=false → `true` — variant disclaimer fields inspected in live response

**Output:** status=ok completeness=partial total_count=n/a count=n/a reason="Served from the local geographic database; not a whole-directory scan scope."
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015-06","requested_variant_suffix":"06","exact_member_variant_verified":false}
plan_participation: {"status":"listed_for_plan","basis_plan_hios":"87226TX0060015","hios_plan_id_match":true,"requested_member_variant":"87226TX0060015-06","requested_variant_suffix":"06","exact_member_variant_verified":false,"variant_note":"The provider source stores bare HIOS plan IDs only; the member-facing variant suffix is stripped for matching and the exact variant cannot be verified from this source.","network_tier":"PREFERRED","years":[2027],"note":"Source record lists this HIOS plan_id (and year, if requested). Bare-HIOS match only; exact member variant not verified."}
search_scope: local_geographic_database

Matches:
- **Tia T. Raymond** (NPI 1013979871, INDIVIDUAL)
  - 7777 Forest Ln Ste B246, Dallas, TX 75230 · phone 9725667730
  - specialties: Pediatrics: Pediatric Cardiology; Internal Medicine: Cardiovascular Disease; Hospitalist

### A1-1003889478-2027 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003889478","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** geo30+source has target=2027 → `true` — source years for target: [[2027]]; minCentroidDist=6.9mi

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **Francis C. Oramalu** (NPI 1003889478, INDIVIDUAL)
  - 1890 N Stonebridge Dr, McKinney, TX 75071 · phone 9725259900
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":6.87,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060015 suffix=null exact_verified=false
  - specialties: Family Medicine

### A1-1003889478-2026 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003889478","plan_id":"87226TX0060015","year":2026,"limit":5}

**Expected (independent):** geo30+source has target=2026 → `false` — source years for target: [[2027]]; minCentroidDist=6.9mi

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060015","year":2026,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A1-1003889478-noyear — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003889478","plan_id":"87226TX0060015","limit":5}

**Expected (independent):** geo30+source has target=any → `true` — source years for target: [[2027]]; minCentroidDist=6.9mi

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060015","year":null,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **Francis C. Oramalu** (NPI 1003889478, INDIVIDUAL)
  - 1890 N Stonebridge Dr, McKinney, TX 75071 · phone 9725259900
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":6.87,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060015 suffix=null exact_verified=false
  - specialties: Family Medicine

### A1-1003889478-get — PASS
**Question:** `get_provider` {"npi":"1003889478","plan_id":"87226TX0060015-06","year":2027}

**Expected (independent):** get_provider listed_for_plan, exact_member_variant_verified=false → `true` — variant disclaimer fields inspected in live response

**Output:** status=ok completeness=partial total_count=n/a count=n/a reason="Served from the local geographic database; not a whole-directory scan scope."
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015-06","requested_variant_suffix":"06","exact_member_variant_verified":false}
plan_participation: {"status":"listed_for_plan","basis_plan_hios":"87226TX0060015","hios_plan_id_match":true,"requested_member_variant":"87226TX0060015-06","requested_variant_suffix":"06","exact_member_variant_verified":false,"variant_note":"The provider source stores bare HIOS plan IDs only; the member-facing variant suffix is stripped for matching and the exact variant cannot be verified from this source.","network_tier":"PREFERRED","years":[2027],"note":"Source record lists this HIOS plan_id (and year, if requested). Bare-HIOS match only; exact member variant not verified."}
search_scope: local_geographic_database

Matches:
- **Francis C. Oramalu** (NPI 1003889478, INDIVIDUAL)
  - 1890 N Stonebridge Dr, McKinney, TX 75071 · phone 9725259900
  - specialties: Family Medicine

### A1-1003813239-2027 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003813239","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** geo30+source has target=2027 → `true` — source years for target: [[2027]]; minCentroidDist=9.9mi

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **Iresh Kumar** (NPI 1003813239, INDIVIDUAL)
  - 8501 Wade Blvd Ste 140, Frisco, TX 75034 · phone 2147059696
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":9.89,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060015 suffix=null exact_verified=false
  - specialties: Pediatrics

### A1-1003813239-2026 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003813239","plan_id":"87226TX0060015","year":2026,"limit":5}

**Expected (independent):** geo30+source has target=2026 → `false` — source years for target: [[2027]]; minCentroidDist=9.9mi

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060015","year":2026,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A1-1003813239-noyear — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003813239","plan_id":"87226TX0060015","limit":5}

**Expected (independent):** geo30+source has target=any → `true` — source years for target: [[2027]]; minCentroidDist=9.9mi

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060015","year":null,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **Iresh Kumar** (NPI 1003813239, INDIVIDUAL)
  - 8501 Wade Blvd Ste 140, Frisco, TX 75034 · phone 2147059696
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":9.89,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060015 suffix=null exact_verified=false
  - specialties: Pediatrics

### A1-1003813239-get — PASS
**Question:** `get_provider` {"npi":"1003813239","plan_id":"87226TX0060015-06","year":2027}

**Expected (independent):** get_provider listed_for_plan, exact_member_variant_verified=false → `true` — variant disclaimer fields inspected in live response

**Output:** status=ok completeness=partial total_count=n/a count=n/a reason="Served from the local geographic database; not a whole-directory scan scope."
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015-06","requested_variant_suffix":"06","exact_member_variant_verified":false}
plan_participation: {"status":"listed_for_plan","basis_plan_hios":"87226TX0060015","hios_plan_id_match":true,"requested_member_variant":"87226TX0060015-06","requested_variant_suffix":"06","exact_member_variant_verified":false,"variant_note":"The provider source stores bare HIOS plan IDs only; the member-facing variant suffix is stripped for matching and the exact variant cannot be verified from this source.","network_tier":"PREFERRED","years":[2027],"note":"Source record lists this HIOS plan_id (and year, if requested). Bare-HIOS match only; exact member variant not verified."}
search_scope: local_geographic_database

Matches:
- **Iresh Kumar** (NPI 1003813239, INDIVIDUAL)
  - 8501 Wade Blvd Ste 140, Frisco, TX 75034 · phone 2147059696
  - specialties: Pediatrics

### A1-1003030776-2027 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003030776","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** geo30+source has target=2027 → `false` — source years for target: [[2027]]; minCentroidDist=33.8mi

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A1-1003030776-2026 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003030776","plan_id":"87226TX0060015","year":2026,"limit":5}

**Expected (independent):** geo30+source has target=2026 → `false` — source years for target: [[2027]]; minCentroidDist=33.8mi

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060015","year":2026,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A1-1003030776-noyear — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003030776","plan_id":"87226TX0060015","limit":5}

**Expected (independent):** geo30+source has target=any → `false` — source years for target: [[2027]]; minCentroidDist=33.8mi

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060015","year":null,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A1-1003030776-get — PASS
**Question:** `get_provider` {"npi":"1003030776","plan_id":"87226TX0060015-06","year":2027}

**Expected (independent):** get_provider listed_for_plan, exact_member_variant_verified=false → `true` — variant disclaimer fields inspected in live response

**Output:** status=ok completeness=partial total_count=n/a count=n/a reason="Served from the local geographic database; not a whole-directory scan scope."
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015-06","requested_variant_suffix":"06","exact_member_variant_verified":false}
plan_participation: {"status":"listed_for_plan","basis_plan_hios":"87226TX0060015","hios_plan_id_match":true,"requested_member_variant":"87226TX0060015-06","requested_variant_suffix":"06","exact_member_variant_verified":false,"variant_note":"The provider source stores bare HIOS plan IDs only; the member-facing variant suffix is stripped for matching and the exact variant cannot be verified from this source.","network_tier":"PREFERRED","years":[2027],"note":"Source record lists this HIOS plan_id (and year, if requested). Bare-HIOS match only; exact member variant not verified."}
search_scope: local_geographic_database

Matches:
- **Aaron Ip** (NPI 1003030776, INDIVIDUAL)
  - 4306 Matlock Rd Ste 116, Arlington, TX 76018 · phone 8174726437
  - 550 S Carrier Pkwy Ste 200, Grand Prairie, TX 75051 · phone 2146770001
  - specialties: Dentist: General Practice

### A1-1003001298-2027 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003001298","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** geo30+source has target=2027 → `false` — source years for target: [[2027]]; minCentroidDist=34.7mi

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A1-1003001298-2026 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003001298","plan_id":"87226TX0060015","year":2026,"limit":5}

**Expected (independent):** geo30+source has target=2026 → `false` — source years for target: [[2027]]; minCentroidDist=34.7mi

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060015","year":2026,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A1-1003001298-noyear — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003001298","plan_id":"87226TX0060015","limit":5}

**Expected (independent):** geo30+source has target=any → `false` — source years for target: [[2027]]; minCentroidDist=34.7mi

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060015","year":null,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A1-1003001298-get — PASS
**Question:** `get_provider` {"npi":"1003001298","plan_id":"87226TX0060015-06","year":2027}

**Expected (independent):** get_provider listed_for_plan, exact_member_variant_verified=false → `true` — variant disclaimer fields inspected in live response

**Output:** status=ok completeness=partial total_count=n/a count=n/a reason="Served from the local geographic database; not a whole-directory scan scope."
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015-06","requested_variant_suffix":"06","exact_member_variant_verified":false}
plan_participation: {"status":"listed_for_plan","basis_plan_hios":"87226TX0060015","hios_plan_id_match":true,"requested_member_variant":"87226TX0060015-06","requested_variant_suffix":"06","exact_member_variant_verified":false,"variant_note":"The provider source stores bare HIOS plan IDs only; the member-facing variant suffix is stripped for matching and the exact variant cannot be verified from this source.","network_tier":"PREFERRED","years":[2027],"note":"Source record lists this HIOS plan_id (and year, if requested). Bare-HIOS match only; exact member variant not verified."}
search_scope: local_geographic_database

Matches:
- **Kasey W. Warren** (NPI 1003001298, INDIVIDUAL)
  - 410 Bolivar St, Sanger, TX 76266 · phone 9404583937
  - specialties: Optometrist

### A3-1003001298-other2027 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003001298","plan_id":"87226TX0060009","year":2027,"limit":5}

**Expected (independent):** geo30+source has 87226TX0060009/2027 → `false` — source 87226TX0060009 years: [[2026,2027]]

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060009","year":2027,"requested_member_variant":"87226TX0060009","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A3-1003001298-other2025 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003001298","plan_id":"87226TX0060009","year":2025,"limit":5}

**Expected (independent):** geo30+source has 87226TX0060009/2025 → `false` — source 87226TX0060009 years: [[2026,2027]]

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060009","year":2025,"requested_member_variant":"87226TX0060009","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A3-1003003609-other2027 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003003609","plan_id":"87226TX0060009","year":2027,"limit":5}

**Expected (independent):** geo30+source has 87226TX0060009/2027 → `true` — source 87226TX0060009 years: [[2026,2027]]

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060009","year":2027,"requested_member_variant":"87226TX0060009","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **Uma B. Pakkivenkata** (NPI 1003003609, INDIVIDUAL)
  - 9900 N Central Expy Ste 215, Dallas, TX 75231 · phone 2143964950
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":16.72,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060009 suffix=null exact_verified=false
  - specialties: Internal Medicine; Internal Medicine: Nephrology

### A3-1003003609-other2025 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003003609","plan_id":"87226TX0060009","year":2025,"limit":5}

**Expected (independent):** geo30+source has 87226TX0060009/2025 → `false` — source 87226TX0060009 years: [[2026,2027]]

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060009","year":2025,"requested_member_variant":"87226TX0060009","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A3-1003006545-other2027 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003006545","plan_id":"87226TX0060009","year":2027,"limit":5}

**Expected (independent):** geo30+source has 87226TX0060009/2027 → `true` — source 87226TX0060009 years: [[2026,2027]]

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060009","year":2027,"requested_member_variant":"87226TX0060009","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **Dione C. Giles** (NPI 1003006545, INDIVIDUAL)
  - 1515 Heritage Dr Ste 105, McKinney, TX 75069 · phone 9725620190
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":6.87,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060009 suffix=null exact_verified=false
  - specialties: Physical Therapist

### A3-1003006545-other2025 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003006545","plan_id":"87226TX0060009","year":2025,"limit":5}

**Expected (independent):** geo30+source has 87226TX0060009/2025 → `false` — source 87226TX0060009 years: [[2026,2027]]

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060009","year":2025,"requested_member_variant":"87226TX0060009","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A-nonexistent-plan — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1013979871","plan_id":"87226TX0060099","year":2027,"limit":5}

**Expected (independent):** nonexistent HIOS matches nothing → `false` — negative control

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060099","year":2027,"requested_member_variant":"87226TX0060099","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A5-1003017096-2027 — PASS
**Question:** `search_facilities` {"location":"Allen, TX","npi":"1003017096","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** facility geo30+source target2027 → `true` — source target years: [[2027]]

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **JEFFERSON DENTAL CARE** (NPI 1003017096, FACILITY)
  - 6851 Matlock Rd, Arlington, TX 76002 · phone 8176358000
  - 1511 S Cooper St, Arlington, TX 76010 · phone 8172264242
  - 6405 S Interstate 35 Ste E, Austin, TX 78744 · phone 9724448888
  - 9511 N Lamar Blvd, Austin, TX 78753 · phone 7374004101
  - 1250 Garth Rd Ste B, Baytown, TX 77520 · phone 8325725820
  - 1204 N Josey Ln, Carrollton, TX 75006 · phone 9724280001
  - 20310 Fm 529 Rd Ste 400, Cypress, TX 77433 · phone 9724448888
  - 5334 Ross Ave Ste 800, Dallas, TX 75206 · phone 2148414200
  - 3311 W Illinois Ave Ste 200, Dallas, TX 75211 · phone 2144512400
  - 3434 W Illinois Ave Ste 310, Dallas, TX 75211 · phone 9724448888
  - 4396 Dfw Tpke Ste 110, Dallas, TX 75211 · phone 2144512424
  - 5848 Abrams Rd, Dallas, TX 75214 · phone 2145450111
  - 1418 S Buckner Blvd, Dallas, TX 75217 · phone 2143984200
  - 2902 S Buckner Blvd Ste 100, Dallas, TX 75227 · phone 2143814242
  - 2428 Gus Thomasson Rd, Dallas, TX 75228 · phone 2142174500
  - 13115 Josey Ln, Dallas, TX 75234 · phone 9722437171
  - 8030 Spring Valley Rd, Dallas, TX 75240 · phone 9727834242
  - 3702 Center St, Deer Park, TX 77536 · phone 8324601896
  - 104 W Camp Wisdom Rd, Duncanville, TX 75116 · phone 2142530380
  - 2800 8th Ave, Fort Worth, TX 76110 · phone 8177693700
  - 3913 Wheeler St, Fort Worth, TX 76111 · phone 6827470111
  - 4200 South Fwy Ste 2, Fort Worth, TX 76115 · phone 8179244220
  - 7410 McCart Ave Ste 100, Fort Worth, TX 76133 · phone 8177693699
  - 6250 Rufe Snow Dr, Fort Worth, TX 76148 · phone 9729080401
  - 3050 S 1st St Ste 233, Garland, TX 75041 · phone 9728404200
  - 3415 W Walnut St, Garland, TX 75042 · phone 9722657888
  - 5826 Broadway Blvd Ste 100, Garland, TX 75043 · phone 9724448888
  - 410 E Pioneer Pkwy Ste 100, Grand Prairie, TX 75051 · phone 9728540111
  - 2301 Fulton St, Houston, TX 77009 · phone 8324870040
  - 6808 Harrisburg Blvd, Houston, TX 77011 · phone 7139286600
  - 9 Uvalde Rd Ste 12, Houston, TX 77015 · phone 8325641620
  - 5900 Lyons Ave, Houston, TX 77020 · phone 2815017550
  - 3333 Telephone Rd Ste H, Houston, TX 77023 · phone 7139902400
  - 10527A Gulf Fwy, Houston, TX 77034 · phone 2815016440
  - 8702 Bellaire Blvd Ste 100, Houston, TX 77036 · phone 7133641770
  - 10411 Veterans Memorial Dr, Houston, TX 77038 · phone 8323995900
  - 12900 Aldine Westfield Rd Ste A, Houston, TX 77039 · phone 8324482600
  - 5406 Airline Dr, Houston, TX 77076 · phone 7138003900
  - 5708 Chimney Rock Rd, Houston, TX 77081 · phone 7133377870
  - 16261B Fm 529 Rd, Houston, TX 77095 · phone 2812005000
  - 11198 Fondren Rd, Houston, TX 77096 · phone 2818228890
  - 398 E Pipeline Rd, Hurst, TX 76053 · phone 8175105900
  - 3733 N Belt Line Rd, Irving, TX 75038 · phone 4693981111
  - 814 E Irving Blvd, Irving, TX 75060 · phone 9722594200
  - 3902 Fry Rd Ste C, Katy, TX 77449 · phone 2819454444
  - 349 S Mason Rd, Katy, TX 77450 · phone 9724448888
  - 701 S Stemmons Fwy Ste 270, Lewisville, TX 75067 · phone 9723500111
  - 2000 Richey St Ste B, Pasadena, TX 77502 · phone 8324870090
  - 1110 E Parker Rd Ste 110, Plano, TX 75074 · phone 9722650111
  - 907 S WW White Rd, San Antonio, TX 78220 · phone 2106487600
  - 529 SW Military Dr, San Antonio, TX 78221 · phone 9724448888
  - 1539 SW Loop 410, San Antonio, TX 78227 · phone 2106758000
  - 14034 Nacogdoches Rd, San Antonio, TX 78247 · phone 2102939100
  - 9793 Culebra Rd Ste 109, San Antonio, TX 78251 · phone 9724448888
  - 9820 Potranco Rd Ste 106, San Antonio, TX 78251 · phone 2102984000
  - 1632 Spencer Hwy, South Houston, TX 77587 · phone 7139101002
  - 22618A Aldine Westfield Rd, Spring, TX 77373 · phone 8327064930
  - 5402 Walzem Rd, Windcrest, TX 78218 · phone 2105994444
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":5.49,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060015 suffix=null exact_verified=false
  - facility_types: DENTAL

### A5-1003037243-2027 — PASS
**Question:** `search_facilities` {"location":"Allen, TX","npi":"1003037243","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** facility geo30+source target2027 → `true` — source target years: [[2027]]

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **TEXAS DENTAL PROFESSIONAL** (NPI 1003037243, FACILITY)
  - 4925 McKinney Ave Ste 101, Dallas, TX 75205 · phone 2145289990
  - 1445 North Loop W Ste 1000, Houston, TX 77008 · phone 7138613231
  - 20065 Katy Fwy, Katy, TX 77450 · phone 2819945050
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":20.62,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060015 suffix=null exact_verified=false
  - facility_types: DENTAL

### A5-1003108721-2027 — PASS
**Question:** `search_facilities` {"location":"Allen, TX","npi":"1003108721","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** facility geo30+source target2027 → `true` — source target years: [[2027]]

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **Pediatric Home Healthcare, LLC** (NPI 1003108721, FACILITY)
  - 1341 W Mockingbird Ln Ste 245E, Dallas, TX 75247 · phone 8663725332
  - 1300 Summit Ave, Fort Worth, TX 76102 · phone 8177107442
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":23.46,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060015 suffix=null exact_verified=false
  - facility_types: ANCILLARY

### A5-1003137167-2027 — PASS
**Question:** `search_facilities` {"location":"Allen, TX","npi":"1003137167","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** facility geo30+source target2027 → `true` — source target years: [[2027]]

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **North Texas Therapy and Home Care** (NPI 1003137167, FACILITY)
  - 17060 Dallas Pkwy Ste 105, Dallas, TX 75248 · phone 4693722022
  - 14160 Dallas Pkwy Ste 415, Dallas, TX 75254 · phone 9723850006
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":12.24,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060015 suffix=null exact_verified=false
  - facility_types: ANCILLARY

### A5-1003141599-2027 — PASS
**Question:** `search_facilities` {"location":"Allen, TX","npi":"1003141599","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** facility geo30+source target2027 → `true` — source target years: [[2027]]

**Output:** status=ok completeness=complete total_count=1 count=1
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **CAVITY CRUSADER** (NPI 1003141599, FACILITY)
  - 4502 River Oaks Pkwy Ste 200, Garland, TX 75044 · phone 2147035490
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":10.63,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060015 suffix=null exact_verified=false
  - facility_types: DENTAL

### A6-1003005646-target2027 — PASS
**Question:** `search_facilities` {"location":"Allen, TX","npi":"1003005646","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** facility without target2027 excluded → `false` — source target entries: []

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A6-1003018516-target2027 — PASS
**Question:** `search_facilities` {"location":"Allen, TX","npi":"1003018516","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** facility without target2027 excluded → `false` — source target entries: []

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

### A6-1003042177-target2027 — PASS
**Question:** `search_facilities` {"location":"Allen, TX","npi":"1003042177","plan_id":"87226TX0060015","year":2027,"limit":5}

**Expected (independent):** facility without target2027 excluded → `false` — source target entries: []

**Output:** status=ok completeness=complete total_count=0 count=0
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

### B-multiTx-1003011297 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003011297","limit":5}

**Expected (independent):** multi-TX locations: geo30 inclusion by min centroid dist → `false` — minDist=39.6mi; source addresses=4

**Output:** status=ok completeness=complete total_count=0 count=0

### B-multiTx-1003020264 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003020264","limit":5}

**Expected (independent):** multi-TX locations: geo30 inclusion by min centroid dist → `true` — minDist=22.0mi; source addresses=4

**Output:** status=ok completeness=complete total_count=1 count=1

Matches:
- **Sara Hennessy** (NPI 1003020264, INDIVIDUAL)
  - 1801 Inwood Rd Ste 100, Dallas, TX 75235 · phone 2146452900
  - 4900 Harry Hines Blvd, Dallas, TX 75235 · phone 2145908000
  - 5151 Harry Hines Blvd, Dallas, TX 75235 · phone 2146358300
  - 5323 Harris Hines Boulevard, Dallas, TX 75390 · phone 2146458300
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":21.96,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Surgery

### B-multiTx-1003041336 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003041336","limit":5}

**Expected (independent):** multi-TX locations: geo30 inclusion by min centroid dist → `true` — minDist=6.9mi; source addresses=3

**Output:** status=ok completeness=complete total_count=1 count=1

Matches:
- **Thomas Kosztowski** (NPI 1003041336, INDIVIDUAL)
  - 3537 S Interstate 35 E Ste 308, Denton, TX 76210 · phone 9403822204
  - 4510 Medical Center Dr Ste 106, McKinney, TX 75069 · phone 9726085000
  - 4001 W 15th St Ste 455, Plano, TX 75093 · phone 4697820660
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":6.87,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Neurological Surgery

### B-multiTx-1003044348 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003044348","limit":5}

**Expected (independent):** multi-TX locations: geo30 inclusion by min centroid dist → `true` — minDist=6.9mi; source addresses=6

**Output:** status=ok completeness=complete total_count=1 count=1

Matches:
- **Bethany Baumgart** (NPI 1003044348, INDIVIDUAL)
  - 2001 Inwood Rd, Dallas, TX 75390 · phone 2146452800
  - 2001 Inwood Road, Dallas, TX 75390 · phone 2146458898
  - 195 Murray Farm Dr Ste 100, Fairview, TX 75069 · phone 2144562084
  - 12500 Dallas Pkwy, Frisco, TX 75033 · phone 4699623605
  - 7609 Preston Rd, Plano, TX 75024 · phone 4693032400
  - 1300 Childrens Way, Prosper, TX 75078 · phone 4693035000
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":6.87,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Audiologist

### B-multiTx-1003127259 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003127259","limit":5}

**Expected (independent):** multi-TX locations: geo30 inclusion by min centroid dist → `true` — minDist=22.0mi; source addresses=7

**Output:** status=ok completeness=complete total_count=1 count=1

Matches:
- **Ilene Chiu** (NPI 1003127259, INDIVIDUAL)
  - 5151 Harry Hines Blvd, Dallas, TX 75235 · phone 2146452080
  - 5200 Harry Hines Blvd, Dallas, TX 75235 · phone 2145905601
  - 6201 Harry Hines Blvd, Dallas, TX 75235 · phone 2146458300
  - 2001 Inwood Rd, Dallas, TX 75390 · phone 2146452800
  - 1301 Pennsylvania Ave, Fort Worth, TX 76104 · phone 8172502000
  - 600 S Main St Ste 2800, Fort Worth, TX 76104 · phone 8178822400
  - 5400 Clearfork Main St, Fort Worth, TX 76109 · phone 8174337000
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":21.96,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Otolaryngology

### B-txOos-1003780370 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003780370","limit":5}

**Expected (independent):** TX+out-of-state: geo30 inclusion by min centroid dist → `true` — minDist=15.7mi; source addresses=2

**Output:** status=ok completeness=complete total_count=1 count=1

Matches:
- **Emily J. Barr** (NPI 1003780370, INDIVIDUAL)
  - 350 Country Meadow Ln, Fulton, MO 65251 · phone 5735565791
  - 4055 Valley View Ln Ste 700, Dallas, TX 75244 · phone 4694667420
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":15.68,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Nurse Practitioner: Family

### B-txOos-1013394162 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1013394162","limit":5}

**Expected (independent):** TX+out-of-state: geo30 inclusion by min centroid dist → `true` — minDist=19.9mi; source addresses=5

**Output:** status=ok completeness=complete total_count=1 count=1

Matches:
- **Aileen H. Padilla** (NPI 1013394162, INDIVIDUAL)
  - 1090 W South Boundary St Ste 600, Perrysburg, OH 43551 · phone 4198431370
  - 2811 E 15th St Ste 102, Tulsa, OK 74104 · phone 9189353240
  - 6048 S Sheridan Rd Ste A, Tulsa, OK 74145 · phone 9189353240
  - 1850 Lakepointe Dr Ste 700, Lewisville, TX 75057 · phone 2143064116
  - 1301 Summer Lee Dr, Rockwall, TX 75032 · phone 2143064116
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":19.94,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Pain Medicine: Pain Medicine; Physical Medicine & Rehabilitation

### B-txOos-1013570787 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1013570787","limit":5}

**Expected (independent):** TX+out-of-state: geo30 inclusion by min centroid dist → `true` — minDist=27.3mi; source addresses=2

**Output:** status=ok completeness=complete total_count=1 count=1

Matches:
- **Shantel McElroy** (NPI 1013570787, INDIVIDUAL)
  - 105 Loudon Rd, Concord, NH 03301 · phone 6038027103
  - 601 Ridgecrest Road Suite 200, Forney, TX 75126 · phone 5128989044
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":27.29,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Behavioral Analyst

### B-boundaryIn-1003348004 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003348004","limit":5}

**Expected (independent):** near-boundary inside (27-30mi): geo30 inclusion by min centroid dist → `true` — minDist=27.1mi; source addresses=2

**Output:** status=ok completeness=complete total_count=1 count=1

Matches:
- **Susamita Kesh** (NPI 1003348004, INDIVIDUAL)
  - 209 N Bonnie Brae St Ste 100, Denton, TX 76201 · phone 9725390086
  - 3051 Churchill Dr Ste 130, Flower Mound, TX 75022 · phone 9725390086
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":27.08,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Allergy & Immunology; Allergy & Immunology: Allergy

### B-boundaryIn-1013371640 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1013371640","limit":5}

**Expected (independent):** near-boundary inside (27-30mi): geo30 inclusion by min centroid dist → `true` — minDist=27.1mi; source addresses=2

**Output:** status=ok completeness=complete total_count=1 count=1

Matches:
- **Ruby Laskin** (NPI 1013371640, INDIVIDUAL)
  - 1615 Lancaster Dr Ste 150, Grapevine, TX 76051 · phone 8179128940
  - 1650 W College St, Grapevine, TX 76051 · phone 8174811588
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":27.09,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Surgery

### B-boundaryIn-1013570787 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1013570787","limit":5}

**Expected (independent):** near-boundary inside (27-30mi): geo30 inclusion by min centroid dist → `true` — minDist=27.3mi; source addresses=2

**Output:** status=ok completeness=complete total_count=1 count=1

Matches:
- **Shantel McElroy** (NPI 1013570787, INDIVIDUAL)
  - 105 Loudon Rd, Concord, NH 03301 · phone 6038027103
  - 601 Ridgecrest Road Suite 200, Forney, TX 75126 · phone 5128989044
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":27.29,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Behavioral Analyst

### B-bufferOut-1003011297 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003011297","limit":5}

**Expected (independent):** buffer-only 30-40mi (excluded at radius30): geo30 inclusion by min centroid dist → `false` — minDist=39.6mi; source addresses=4

**Output:** status=ok completeness=complete total_count=0 count=0

### B-bufferOut-1003030776 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003030776","limit":5}

**Expected (independent):** buffer-only 30-40mi (excluded at radius30): geo30 inclusion by min centroid dist → `false` — minDist=33.8mi; source addresses=2

**Output:** status=ok completeness=complete total_count=0 count=0

### B-bufferOut-1003077355 — PASS
**Question:** `search_providers` {"location":"Allen, TX","npi":"1003077355","limit":5}

**Expected (independent):** buffer-only 30-40mi (excluded at radius30): geo30 inclusion by min centroid dist → `false` — minDist=36.7mi; source addresses=2

**Output:** status=ok completeness=complete total_count=0 count=0

### B-fac-1003017096 — PASS
**Question:** `search_facilities` {"location":"Allen, TX","npi":"1003017096","limit":5}

**Expected (independent):** facility multi-address: geo30 inclusion by min centroid dist → `true` — minDist=5.5mi; source addresses=58

**Output:** status=ok completeness=complete total_count=1 count=1

Matches:
- **JEFFERSON DENTAL CARE** (NPI 1003017096, FACILITY)
  - 6851 Matlock Rd, Arlington, TX 76002 · phone 8176358000
  - 1511 S Cooper St, Arlington, TX 76010 · phone 8172264242
  - 6405 S Interstate 35 Ste E, Austin, TX 78744 · phone 9724448888
  - 9511 N Lamar Blvd, Austin, TX 78753 · phone 7374004101
  - 1250 Garth Rd Ste B, Baytown, TX 77520 · phone 8325725820
  - 1204 N Josey Ln, Carrollton, TX 75006 · phone 9724280001
  - 20310 Fm 529 Rd Ste 400, Cypress, TX 77433 · phone 9724448888
  - 5334 Ross Ave Ste 800, Dallas, TX 75206 · phone 2148414200
  - 3311 W Illinois Ave Ste 200, Dallas, TX 75211 · phone 2144512400
  - 3434 W Illinois Ave Ste 310, Dallas, TX 75211 · phone 9724448888
  - 4396 Dfw Tpke Ste 110, Dallas, TX 75211 · phone 2144512424
  - 5848 Abrams Rd, Dallas, TX 75214 · phone 2145450111
  - 1418 S Buckner Blvd, Dallas, TX 75217 · phone 2143984200
  - 2902 S Buckner Blvd Ste 100, Dallas, TX 75227 · phone 2143814242
  - 2428 Gus Thomasson Rd, Dallas, TX 75228 · phone 2142174500
  - 13115 Josey Ln, Dallas, TX 75234 · phone 9722437171
  - 8030 Spring Valley Rd, Dallas, TX 75240 · phone 9727834242
  - 3702 Center St, Deer Park, TX 77536 · phone 8324601896
  - 104 W Camp Wisdom Rd, Duncanville, TX 75116 · phone 2142530380
  - 2800 8th Ave, Fort Worth, TX 76110 · phone 8177693700
  - 3913 Wheeler St, Fort Worth, TX 76111 · phone 6827470111
  - 4200 South Fwy Ste 2, Fort Worth, TX 76115 · phone 8179244220
  - 7410 McCart Ave Ste 100, Fort Worth, TX 76133 · phone 8177693699
  - 6250 Rufe Snow Dr, Fort Worth, TX 76148 · phone 9729080401
  - 3050 S 1st St Ste 233, Garland, TX 75041 · phone 9728404200
  - 3415 W Walnut St, Garland, TX 75042 · phone 9722657888
  - 5826 Broadway Blvd Ste 100, Garland, TX 75043 · phone 9724448888
  - 410 E Pioneer Pkwy Ste 100, Grand Prairie, TX 75051 · phone 9728540111
  - 2301 Fulton St, Houston, TX 77009 · phone 8324870040
  - 6808 Harrisburg Blvd, Houston, TX 77011 · phone 7139286600
  - 9 Uvalde Rd Ste 12, Houston, TX 77015 · phone 8325641620
  - 5900 Lyons Ave, Houston, TX 77020 · phone 2815017550
  - 3333 Telephone Rd Ste H, Houston, TX 77023 · phone 7139902400
  - 10527A Gulf Fwy, Houston, TX 77034 · phone 2815016440
  - 8702 Bellaire Blvd Ste 100, Houston, TX 77036 · phone 7133641770
  - 10411 Veterans Memorial Dr, Houston, TX 77038 · phone 8323995900
  - 12900 Aldine Westfield Rd Ste A, Houston, TX 77039 · phone 8324482600
  - 5406 Airline Dr, Houston, TX 77076 · phone 7138003900
  - 5708 Chimney Rock Rd, Houston, TX 77081 · phone 7133377870
  - 16261B Fm 529 Rd, Houston, TX 77095 · phone 2812005000
  - 11198 Fondren Rd, Houston, TX 77096 · phone 2818228890
  - 398 E Pipeline Rd, Hurst, TX 76053 · phone 8175105900
  - 3733 N Belt Line Rd, Irving, TX 75038 · phone 4693981111
  - 814 E Irving Blvd, Irving, TX 75060 · phone 9722594200
  - 3902 Fry Rd Ste C, Katy, TX 77449 · phone 2819454444
  - 349 S Mason Rd, Katy, TX 77450 · phone 9724448888
  - 701 S Stemmons Fwy Ste 270, Lewisville, TX 75067 · phone 9723500111
  - 2000 Richey St Ste B, Pasadena, TX 77502 · phone 8324870090
  - 1110 E Parker Rd Ste 110, Plano, TX 75074 · phone 9722650111
  - 907 S WW White Rd, San Antonio, TX 78220 · phone 2106487600
  - 529 SW Military Dr, San Antonio, TX 78221 · phone 9724448888
  - 1539 SW Loop 410, San Antonio, TX 78227 · phone 2106758000
  - 14034 Nacogdoches Rd, San Antonio, TX 78247 · phone 2102939100
  - 9793 Culebra Rd Ste 109, San Antonio, TX 78251 · phone 9724448888
  - 9820 Potranco Rd Ste 106, San Antonio, TX 78251 · phone 2102984000
  - 1632 Spencer Hwy, South Houston, TX 77587 · phone 7139101002
  - 22618A Aldine Westfield Rd, Spring, TX 77373 · phone 8327064930
  - 5402 Walzem Rd, Windcrest, TX 78218 · phone 2105994444
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":5.49,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - facility_types: DENTAL

### B-fac-1003037243 — PASS
**Question:** `search_facilities` {"location":"Allen, TX","npi":"1003037243","limit":5}

**Expected (independent):** facility multi-address: geo30 inclusion by min centroid dist → `true` — minDist=20.6mi; source addresses=3

**Output:** status=ok completeness=complete total_count=1 count=1

Matches:
- **TEXAS DENTAL PROFESSIONAL** (NPI 1003037243, FACILITY)
  - 4925 McKinney Ave Ste 101, Dallas, TX 75205 · phone 2145289990
  - 1445 North Loop W Ste 1000, Houston, TX 77008 · phone 7138613231
  - 20065 Katy Fwy, Katy, TX 77450 · phone 2819945050
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":20.62,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - facility_types: DENTAL

### B-fac-1003049032 — PASS
**Question:** `search_facilities` {"location":"Allen, TX","npi":"1003049032","limit":5}

**Expected (independent):** facility multi-address: geo30 inclusion by min centroid dist → `false` — minDist=39.3mi; source addresses=5

**Output:** status=ok completeness=complete total_count=0 count=0

### B-emptyzip-75011 — PASS
**Question:** `search_providers` {"location":"Allen, TX","zip_code":"75011","limit":5}

**Expected (independent):** candidate ZIP with no retained addresses returns 0 → `0` — DB verified: no addresses rows for this candidate ZIP

**Output:** status=ok completeness=complete total_count=0 count=0

### C:Cardiology — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"Cardiology","limit":1}

**Expected (independent):** geo30 substring count for 'Cardiology' → `130` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=130 count=1

Matches:
- **Abul N. Khan** (NPI 1265562110, INDIVIDUAL)
  - 221 W Colorado Blvd Ste 831, Dallas, TX 75208 · phone 2149337430
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":26.72,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Internal Medicine: Cardiovascular Disease; Internal Medicine: Interventional Cardiology

### C:cardiology — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"cardiology","limit":1}

**Expected (independent):** geo30 substring count for 'cardiology' → `130` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=130 count=1

Matches:
- **Abul N. Khan** (NPI 1265562110, INDIVIDUAL)
  - 221 W Colorado Blvd Ste 831, Dallas, TX 75208 · phone 2149337430
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":26.72,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Internal Medicine: Cardiovascular Disease; Internal Medicine: Interventional Cardiology

### C:CARDIOLOGY — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"CARDIOLOGY","limit":1}

**Expected (independent):** geo30 substring count for 'CARDIOLOGY' → `130` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=130 count=1

Matches:
- **Abul N. Khan** (NPI 1265562110, INDIVIDUAL)
  - 221 W Colorado Blvd Ste 831, Dallas, TX 75208 · phone 2149337430
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":26.72,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Internal Medicine: Cardiovascular Disease; Internal Medicine: Interventional Cardiology

### C:Cardiologist — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"Cardiologist","limit":1}

**Expected (independent):** geo30 substring count for 'Cardiologist' → `0` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=0 count=0

### C:Internal Medicine — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"Internal Medicine","limit":1}

**Expected (independent):** geo30 substring count for 'Internal Medicine' → `1652` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=1652 count=1

Matches:
- **Aalaap Desai** (NPI 1730760687, INDIVIDUAL)
  - 1725 Spring Hill Ave, Mobile, AL 36604 · phone 2514352400
  - 5 Mobile Infirmary Cir, Mobile, AL 36607 · phone 2514352400
  - 6201 Harry Hines Blvd, Dallas, TX 75235 · phone 2146453597
  - 12500 Dallas Pkwy, Frisco, TX 75033 · phone 4696049130
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":16.58,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Family Medicine; Internal Medicine; Hospitalist

### C:Internal Medicine Physician — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"Internal Medicine Physician","limit":1}

**Expected (independent):** geo30 substring count for 'Internal Medicine Physician' → `0` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=0 count=0

### C:Family Medicine — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"Family Medicine","limit":1}

**Expected (independent):** geo30 substring count for 'Family Medicine' → `596` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=596 count=1

Matches:
- **Aalaap Desai** (NPI 1730760687, INDIVIDUAL)
  - 1725 Spring Hill Ave, Mobile, AL 36604 · phone 2514352400
  - 5 Mobile Infirmary Cir, Mobile, AL 36607 · phone 2514352400
  - 6201 Harry Hines Blvd, Dallas, TX 75235 · phone 2146453597
  - 12500 Dallas Pkwy, Frisco, TX 75033 · phone 4696049130
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":16.58,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Family Medicine; Internal Medicine; Hospitalist

### C:Family Nurse Practitioner — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"Family Nurse Practitioner","limit":1}

**Expected (independent):** geo30 substring count for 'Family Nurse Practitioner' → `0` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=0 count=0

### C:Pediatrics — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"Pediatrics","limit":1}

**Expected (independent):** geo30 substring count for 'Pediatrics' → `678` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=678 count=1

Matches:
- **Aakash Goyal** (NPI 1447468988, INDIVIDUAL)
  - 12400 Dallas Pkwy, Frisco, TX 75033 · phone 4694952340
  - 7609 Preston Rd, Plano, TX 75024 · phone 2146458300
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":7.43,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Pediatrics: Pediatric Gastroenterology

### C:Pediatric — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"Pediatric","limit":1}

**Expected (independent):** geo30 substring count for 'Pediatric' → `774` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=774 count=1

Matches:
- **Aakash Goyal** (NPI 1447468988, INDIVIDUAL)
  - 12400 Dallas Pkwy, Frisco, TX 75033 · phone 4694952340
  - 7609 Preston Rd, Plano, TX 75024 · phone 2146458300
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":7.43,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Pediatrics: Pediatric Gastroenterology

### C:Pediatric Cardiology — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"Pediatric Cardiology","limit":1}

**Expected (independent):** geo30 substring count for 'Pediatric Cardiology' → `54` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=54 count=1

Matches:
- **Amira S. Soliman** (NPI 1699054163, INDIVIDUAL)
  - 1935 Medical District Dr Ste E305, Dallas, TX 75235 · phone 2144562729
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":21.96,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Pediatrics; Pediatrics: Pediatric Cardiology

### C:OB/GYN — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"OB/GYN","limit":1}

**Expected (independent):** geo30 substring count for 'OB/GYN' → `7` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=7 count=1

Matches:
- **Amit Patel** (NPI 1336131812, INDIVIDUAL)
  - 9900 N Central Expy Ste 215, Dallas, TX 75231 · phone 4699994519
  - 2301 Marsh Ln, Plano, TX 75093 · phone 4699994519
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":9.07,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Obstetrics & Gynecology; Female Pelvic Medicine and Reconstructive Surgery, OB/GYN

### C:Obstetrics & Gynecology — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"Obstetrics & Gynecology","limit":1}

**Expected (independent):** geo30 substring count for 'Obstetrics & Gynecology' → `318` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=318 count=1

Matches:
- **Aarti Kumar** (NPI 1578199048, INDIVIDUAL)
  - 5200 Harry Hines Blvd, Dallas, TX 75235 · phone 2145905601
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":21.96,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Obstetrics & Gynecology

### C:OBGYN — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"OBGYN","limit":1}

**Expected (independent):** geo30 substring count for 'OBGYN' → `0` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=0 count=0

### C:Gynecology — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"Gynecology","limit":1}

**Expected (independent):** geo30 substring count for 'Gynecology' → `318` — expected computed independently from DB specialties_json + ZIP-centroid <=30mi

**Output:** status=ok completeness=complete total_count=318 count=1

Matches:
- **Aarti Kumar** (NPI 1578199048, INDIVIDUAL)
  - 5200 Harry Hines Blvd, Dallas, TX 75235 · phone 2145905601
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":21.96,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Obstetrics & Gynecology

### C:Cardiology+target2027 — PASS
**Question:** `search_providers` {"location":"Allen, TX","specialty":"Cardiology","plan_id":"87226TX0060015","year":2027,"limit":1}

**Expected (independent):** geo30 cardiology substring AND target2027 → `57` — combined specialty+plan+geo

**Output:** status=ok completeness=complete total_count=57 count=1
plan_filter: {"requested_hios":"87226TX0060015","year":2027,"requested_member_variant":"87226TX0060015","requested_variant_suffix":null,"exact_member_variant_verified":false}

Matches:
- **Alexander Postalian** (NPI 1821436635, INDIVIDUAL)
  - 6624 Fannin St Ste 2600, Dallas, TX 75219 · phone 7137907401
  - 6624 Fannin St Ste 2600, Houston, TX 77030 · phone 7136009337
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":22.09,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=listed_for_plan hios_match=true requested_variant=87226TX0060015 suffix=null exact_verified=false
  - specialties: Internal Medicine: Interventional Cardiology; Internal Medicine: Cardiovascular Disease; Internal Medicine

### C:facility-specialty — PASS
**Question:** `search_facilities` {"location":"Allen, TX","specialty":"Cardiology","limit":1}

**Expected (independent):** facility specialty filter matches nothing (source has no facility specialty) → `0` — facilities carry no specialty text

**Output:** status=ok completeness=complete total_count=0 count=0

### C:get-multi-specialty — PASS
**Question:** `get_provider` {"npi":"1588770804"}

**Expected (independent):** multiple specialties preserved without duplication → `"5 specialties"` — get_provider specialties vs source specialty[]

**Output:** status=ok completeness=partial total_count=n/a count=n/a reason="Served from the local geographic database; not a whole-directory scan scope."
plan_participation: {"status":"not_evaluated","basis_plan_hios":null,"hios_plan_id_match":false,"requested_member_variant":null,"requested_variant_suffix":null,"exact_member_variant_verified":false,"variant_note":"The provider source stores bare HIOS plan IDs only; the member-facing variant suffix is stripped for matching and the exact variant cannot be verified from this source.","note":"No plan was requested; provider_plans in the record are listed verbatim."}
search_scope: local_geographic_database

Matches:
- **Paula H. Gillman** (NPI 1588770804, INDIVIDUAL)
  - 1610 Richardson Dr, Richardson, TX 75080 · phone 8449413087
  - specialties: Nurse Practitioner; Nurse Practitioner: Family; Nurse Practitioner: Gerontology; Family Medicine; Nurse Practitioner: Adult Health

### C:city-exact-allen — PASS
**Question:** `search_providers` {"location":"Allen, TX","city":"Allen","specialty":"Cardiology","limit":1}

**Expected (independent):** exact city=Allen (case-insensitive whole-name) cardiology geo30 count → `2` — city filter is exact equality, not substring; expected computed with exact-city predicate over DB addresses

**Output:** status=ok completeness=complete total_count=2 count=1

Matches:
- **Arun K. Padala** (NPI 1982803458, INDIVIDUAL)
  - 1105 Central Expy N Ste 120, Allen, TX 75013 · phone 9727471000
  - 12500 Dallas Pkwy Ste 4600, Frisco, TX 75033 · phone 4694959001
  - 12500 Dallas Pkwy, Frisco, TX 75033 · phone 4694959001
  - distance: {"basis":"zip_centroid","reference_zip":"75013","best_zip_tier":null,"distance_miles":1.27,"within_radius":true,"note":"Distance uses the ZIP-code centroid (ZIP areas are not Census ZCTAs and a centroid is not the street address); treat as approximate. Source records carry no coordinates for this address."}
  - plan_participation: status=not_evaluated hios_match=false requested_variant=null suffix=null exact_verified=false
  - specialties: Internal Medicine: Cardiovascular Disease; Internal Medicine; Internal Medicine: Interventional Cardiology

### C:city-partial-all — PASS
**Question:** `search_providers` {"location":"Allen, TX","city":"All","limit":1}

**Expected (independent):** partial city term 'All' matches no city exactly → `0` — no city is exactly named 'All' in retained addresses

**Output:** status=ok completeness=complete total_count=0 count=0

## 11. Appendix — all city names in the database

Distinct (city, state) rows as stored: **1390**. Distinct case-insensitive city
names: **1202**.
Texas rows: **624**. Every retained record has at
least one Texas address; out-of-state city rows exist because retained records keep *all*
their source addresses, including secondary locations elsewhere.

### Allen vs McAllen — ZIP evidence

| City | State | ZIP | Provider addresses | Facility addresses | Distinct ZIPs in city |
|---|---|---|---:|---:|---:|
| ALLEN | TX | 75002 | 63 | 44 | 2 |
| ALLEN | TX | 75013 | 339 | 127 | 2 |
| Allen | TX | 75002 | 63 | 44 | 2 |
| Allen | TX | 75013 | 339 | 127 | 2 |

| City | State | ZIP | Provider addresses | Facility addresses | Distinct ZIPs in city |
|---|---|---|---:|---:|---:|
| McAllen | TX | 78501 | 3 | 22 | 3 |
| McAllen | TX | 78503 | 6 | 25 | 3 |
| McAllen | TX | 78504 | 3 | 15 | 3 |
| Mcallen | TX | 78503 | 6 | 25 | 2 |
| Mcallen | TX | 78504 | 3 | 15 | 2 |

Allen's ZIPs (75002, 75013) are both in the 30-mile candidate set (292 ZIPs).
The other city's ZIPs (78501, 78503, 78504) are **none** of them candidate ZIPs: those
records exist in the DB only as secondary addresses of providers/facilities retained via
a candidate-ZIP address elsewhere. Pre-fix substring city matching (city=Allen) matched
those 785xx addresses; exact matching now excludes them. Verified live after the fix:
city=Allen + Cardiology -> total 2 (both Allen); city=All -> 0; city=McAllen -> 9.

### Complete city list (1390 rows)

| City | State | Providers | Facilities | Addresses | ZIPs |
|---|---|---:|---:|---:|---|
| Aberdeen | WA | 0 | 1 | 1 | 98520 |
| Abilene | TX | 6 | 47 | 65 | 79602,79601,79606,79605,79603 |
| Acworth | GA | 0 | 1 | 23 | 30101 |
| Ada | OK | 1 | 0 | 1 | 74820 |
| ADDISON | TX | 0 | 8 | 8 | 75001 |
| Addison | TX | 42 | 29 | 77 | 75001 |
| Aiken | SC | 0 | 3 | 8 | 29803,29801 |
| Akron | OH | 2 | 2 | 4 | 44304,44312,44313,44333 |
| Alamo | TX | 2 | 3 | 5 | 78516 |
| Alamogordo | NM | 0 | 1 | 1 | 88310 |
| Alba | TX | 0 | 3 | 3 | 75410 |
| Albany | GA | 0 | 1 | 4 | 31701 |
| Albany | TX | 0 | 14 | 14 | 76430 |
| Albuquerque | NM | 0 | 2 | 5 | 87110,87114,87109 |
| Aledo | TX | 2 | 1 | 3 | 76008 |
| Alexandria | VA | 0 | 1 | 1 | 22311 |
| Algonquin | IL | 0 | 1 | 1 | 60102 |
| Alice | TX | 0 | 19 | 19 | 78332 |
| Aliquippa | PA | 1 | 0 | 1 | 15001 |
| ALLEN | TX | 0 | 22 | 22 | 75013,75002 |
| Allen | TX | 364 | 121 | 551 | 75013,75002 |
| Allentown | PA | 0 | 1 | 1 | 18104 |
| Alpharetta | GA | 0 | 3 | 19 | 30009,30004,30022 |
| Alpine | TX | 0 | 16 | 16 | 79830 |
| Altamonte Springs | FL | 0 | 1 | 1 | 32701 |
| Alton | IL | 0 | 1 | 1 | 62002 |
| Alvin | TX | 0 | 5 | 5 | 77511 |
| Amarillo | TX | 11 | 41 | 82 | 79106,79109,79107,79124,79121,79103,79119,79110,79102 |
| Anahuac | TX | 0 | 13 | 13 | 77514 |
| Anderson | SC | 1 | 1 | 2 | 29621 |
| Anderson | TX | 0 | 15 | 15 | 77830 |
| Andrews | TX | 0 | 15 | 16 | 79714 |
| Angleton | TX | 0 | 1 | 1 | 77515 |
| ANNA | TX | 0 | 6 | 6 | 75409 |
| Anna | TX | 34 | 21 | 61 | 75409 |
| Anson | TX | 0 | 14 | 14 | 79501 |
| Apache Junction | AZ | 0 | 1 | 1 | 85120 |
| Aransas Pass | TX | 0 | 16 | 20 | 78336,78335 |
| Archer City | TX | 0 | 14 | 14 | 76351 |
| Ardmore | PA | 0 | 1 | 1 | 19003 |
| ARGYLE | TX | 0 | 2 | 2 | 76226 |
| Argyle | TX | 43 | 14 | 59 | 76226 |
| ARLINGTON | TX | 0 | 53 | 53 | 76015,76018,76006,76014,76011,76010,76012,76013 |
| Arlington | TX | 704 | 302 | 1180 | 76013,76014,76012,76017,76016,76011,76015,76018,76006,76010,76001,76005,76002 |
| Arlington | WA | 0 | 1 | 2 | 98223 |
| Arlington Heights | IL | 0 | 1 | 5 | 60004,60005 |
| Armstrong | TX | 0 | 3 | 3 | 78338 |
| Artesia Wells | TX | 0 | 4 | 4 | 78001 |
| Asherton | TX | 0 | 4 | 4 | 78827 |
| Ashland | NE | 0 | 1 | 1 | 68003 |
| Ashtabula | OH | 1 | 0 | 1 | 44004 |
| Aspermont | TX | 0 | 14 | 14 | 79502 |
| Astoria | NY | 0 | 1 | 1 | 11103 |
| Atascocita | TX | 0 | 2 | 2 | 77346 |
| Athens | GA | 0 | 2 | 3 | 30601,30606,30607 |
| Athens | TX | 22 | 27 | 53 | 75751,75752 |
| Atlanta | GA | 5 | 9 | 33 | 30326,30303,30354,30322,30305,30312,30331,30342,30339,30344,30329,30328,30374,30338,30318 |
| AUBREY | TX | 0 | 3 | 3 | 76227 |
| Aubrey | TX | 23 | 17 | 41 | 76227 |
| Augusta | GA | 0 | 1 | 72 | 30909,30912,30904,30907,30901,30906 |
| Aurora | MO | 0 | 1 | 3 | 65605 |
| Austell | GA | 0 | 1 | 37 | 30106 |
| Austin | TX | 59 | 99 | 372 | 78734,78746,78730,78752,78705,78753,78726,78751,78754,78702,78745,78741,78759,78744,78731,78758,78704,78749,78723,78757,78747,78735,78748,73301,78717,78738,78756,78728,78729,78701,78750,78722,78703,78727,78732,78737,78708 |
| Ava | MO | 0 | 1 | 1 | 65608 |
| Avondale | AZ | 0 | 1 | 1 | 85392 |
| Azle | TX | 1 | 11 | 14 | 76020 |
| Bainbridge Island | WA | 0 | 1 | 1 | 98110 |
| Baird | TX | 0 | 14 | 14 | 79504 |
| BALCH SPRINGS | TX | 0 | 4 | 4 | 75180 |
| Balch Springs | TX | 29 | 14 | 43 | 75180 |
| Ballinger | TX | 0 | 14 | 14 | 76821 |
| Bandera | TX | 0 | 17 | 18 | 78003 |
| Barbourville | KY | 0 | 2 | 2 | 40906 |
| Bardstown | KY | 0 | 2 | 9 | 40004 |
| Barksdale | TX | 0 | 4 | 4 | 78828 |
| Barnesville | GA | 0 | 1 | 3 | 30204 |
| Barrington | IL | 0 | 1 | 1 | 60010 |
| Barstow | TX | 0 | 3 | 3 | 79719 |
| BARTONVILLE | TX | 0 | 1 | 1 | 76226 |
| Bartonville | TX | 5 | 1 | 6 | 76226 |
| Bastrop | TX | 2 | 23 | 25 | 78602 |
| Batesville | TX | 0 | 3 | 3 | 78829 |
| Baton Rouge | LA | 1 | 2 | 3 | 70808,70809,70816 |
| Bay City | TX | 0 | 15 | 15 | 77414 |
| Bay Shore | NY | 0 | 1 | 1 | 11706 |
| Baytown | TX | 4 | 21 | 37 | 77521,77523,77520 |
| Beachwood | OH | 0 | 2 | 2 | 44122 |
| Beacon | NY | 0 | 1 | 1 | 12508 |
| Beaumont | TX | 6 | 45 | 63 | 77706,77705,77703,77702,77701,77708,77707 |
| Bedford | NH | 0 | 1 | 1 | 03110 |
| BEDFORD | TX | 0 | 15 | 15 | 76021,76022 |
| Bedford | TX | 199 | 85 | 309 | 76022,76021 |
| Bee Cave | TX | 4 | 2 | 7 | 78738 |
| Beeville | TX | 0 | 17 | 17 | 78102 |
| Bellaire | TX | 2 | 5 | 7 | 77401 |
| Bellevue | WA | 0 | 1 | 13 | 98004,98008,98005,98007,98006 |
| Bellingham | WA | 1 | 1 | 12 | 98225,98226 |
| Bellmead | TX | 1 | 1 | 2 | 76705 |
| BELLS | TX | 0 | 1 | 1 | 75414 |
| Bellville | TX | 0 | 14 | 14 | 77418 |
| Belton | TX | 0 | 5 | 5 | 76513 |
| Ben Franklin | TX | 0 | 3 | 3 | 75415 |
| Benbrook | TX | 0 | 1 | 1 | 76109 |
| Benjamin | TX | 0 | 14 | 14 | 79505 |
| Bensalem | PA | 0 | 1 | 1 | 19020 |
| Benton | KY | 0 | 2 | 2 | 42025 |
| Bentonville | AR | 0 | 3 | 3 | 72712 |
| Berclair | TX | 0 | 4 | 4 | 78107 |
| Berea | KY | 0 | 2 | 10 | 40403 |
| Bergheim | TX | 0 | 4 | 4 | 78004 |
| Berwyn | IL | 0 | 1 | 1 | 60402 |
| Bessemer | AL | 1 | 0 | 1 | 35023 |
| Bethlehem | PA | 0 | 1 | 1 | 18017 |
| Beverly Hills | MI | 0 | 1 | 1 | 48025 |
| Big Lake | TX | 0 | 14 | 14 | 76932 |
| Big Spring | TX | 0 | 22 | 33 | 79720 |
| Bigfoot | TX | 0 | 4 | 4 | 78005 |
| Biloxi | MS | 0 | 1 | 1 | 39531 |
| Birdsboro | PA | 0 | 1 | 1 | 19508 |
| Birmingham | AL | 1 | 2 | 4 | 35249,35242,35209 |
| Blaine | WA | 0 | 1 | 1 | 98230 |
| Blanco | TX | 0 | 4 | 4 | 78606 |
| Blanding | UT | 1 | 0 | 1 | 84511 |
| Boca Raton | FL | 1 | 1 | 2 | 33486,33431 |
| Boerne | TX | 0 | 24 | 28 | 78006 |
| Boiceville | NY | 0 | 1 | 1 | 12412 |
| Boiling Springs | SC | 0 | 1 | 1 | 29316 |
| Bolingbrook | IL | 1 | 0 | 1 | 60440 |
| Bolivar | MO | 0 | 2 | 4 | 65613 |
| Bonham | TX | 3 | 17 | 20 | 75418 |
| Bonney Lake | WA | 0 | 1 | 3 | 98391 |
| Booneville | AR | 0 | 1 | 1 | 72927 |
| Booneville | MS | 0 | 1 | 1 | 38829 |
| Boonville | IN | 0 | 2 | 4 | 47601 |
| Borger | TX | 0 | 1 | 2 | 79007 |
| Boston | MA | 0 | 1 | 1 | 02110 |
| Bothell | WA | 0 | 2 | 4 | 98012,98021,98011 |
| Bowie | TX | 1 | 2 | 3 | 76230 |
| Bowling Green | MO | 0 | 1 | 3 | 63334 |
| Boyd | TX | 0 | 2 | 2 | 76023 |
| Brackettville | TX | 0 | 15 | 15 | 78832 |
| Brady | TX | 0 | 16 | 16 | 76825 |
| Brandenburg | KY | 0 | 2 | 4 | 40108 |
| Brandon | FL | 0 | 1 | 1 | 33511 |
| Branson | MO | 0 | 1 | 9 | 65616 |
| Brashear | TX | 0 | 3 | 3 | 75420 |
| Breckenridge | TX | 0 | 17 | 17 | 76424 |
| Bremen | IN | 0 | 1 | 1 | 46506 |
| Bremerton | WA | 0 | 1 | 3 | 98311,98337 |
| Brenham | TX | 13 | 19 | 32 | 77833 |
| Brentwood | NY | 0 | 1 | 2 | 11717 |
| Brentwood | TN | 1 | 3 | 4 | 37027 |
| Brick | NJ | 0 | 2 | 2 | 08724 |
| Bridge City | TX | 1 | 2 | 3 | 77611 |
| Bridgeport | TX | 0 | 4 | 4 | 76426 |
| Bridgeton | MO | 0 | 1 | 1 | 63044 |
| Brighton | MI | 0 | 1 | 1 | 48116 |
| Bristol | PA | 0 | 1 | 1 | 19007 |
| Broken Arrow | OK | 1 | 3 | 4 | 74012,74011 |
| Broken Bow | OK | 0 | 1 | 1 | 74728 |
| Bronx | NY | 0 | 1 | 10 | 10453,10469,10455,10458,10468,10459,10452 |
| Brooklyn | NY | 0 | 1 | 13 | 11229,11216,11209,11235,11220,11222,11211,11219 |
| Brooksville | FL | 0 | 1 | 1 | 34601 |
| Brownfield | TX | 0 | 15 | 15 | 79316 |
| Brownsville | TX | 1 | 30 | 39 | 78526,78520,78521 |
| Brownwood | TX | 0 | 6 | 6 | 76801 |
| Bryan | TX | 1 | 9 | 17 | 77802,77807 |
| Bryant | AR | 1 | 0 | 1 | 72022 |
| Buckley | WA | 0 | 1 | 2 | 98321 |
| Buda | TX | 0 | 7 | 7 | 78610 |
| Buffalo Grove | IL | 1 | 1 | 2 | 60089 |
| Buford | GA | 1 | 0 | 2 | 30519 |
| Bulverde | TX | 1 | 7 | 8 | 78163 |
| Burleson | TX | 34 | 50 | 101 | 76028 |
| Burlington | KY | 0 | 1 | 1 | 41005 |
| Burnet | TX | 0 | 16 | 16 | 78611 |
| Byron Center | MI | 0 | 1 | 1 | 49315 |
| Cabot | AR | 0 | 1 | 1 | 72023 |
| Caddo Mills | TX | 5 | 6 | 11 | 75135 |
| Caldwell | TX | 1 | 15 | 16 | 77836 |
| Calvert City | KY | 0 | 2 | 4 | 42029 |
| Camas | WA | 0 | 1 | 1 | 98607 |
| Cambridge | OH | 0 | 1 | 1 | 43725 |
| Cameron | TX | 0 | 15 | 15 | 76520 |
| Camp Wood | TX | 0 | 4 | 4 | 78833 |
| Campbell | CA | 0 | 1 | 1 | 95008 |
| Campbell | TX | 0 | 4 | 4 | 75422 |
| Campbellsville | KY | 0 | 2 | 2 | 42718 |
| Campbellton | TX | 0 | 2 | 2 | 78008 |
| Canadian | TX | 0 | 14 | 14 | 79014 |
| Canton | GA | 1 | 1 | 16 | 30114 |
| Canton | MO | 0 | 1 | 1 | 63435 |
| Canton | TX | 0 | 17 | 17 | 75103 |
| Canyon Lake | TX | 0 | 1 | 1 | 78133 |
| Cape Girardeau | MO | 1 | 1 | 3 | 63701,63703 |
| Carlsbad | CA | 0 | 1 | 1 | 92010 |
| Carlsbad | NM | 0 | 1 | 1 | 88220 |
| Carnation | WA | 0 | 1 | 1 | 98014 |
| Carrizo Springs | TX | 0 | 15 | 15 | 78834 |
| Carrollton | KY | 1 | 2 | 5 | 41008 |
| CARROLLTON | TX | 0 | 22 | 22 | 75010,75007,75006 |
| Carrollton | TX | 235 | 150 | 416 | 75010,75006,75007 |
| Cartersville | GA | 0 | 1 | 3 | 30121,30120 |
| Carthage | IL | 0 | 1 | 1 | 62321 |
| Carthage | TX | 0 | 13 | 13 | 75633 |
| Casa Grande | AZ | 0 | 1 | 1 | 85194 |
| Cassville | MO | 0 | 1 | 2 | 65625 |
| Castroville | TX | 0 | 8 | 9 | 78009 |
| Cedar Falls | IA | 0 | 1 | 1 | 50613 |
| Cedar Grove | NJ | 0 | 1 | 1 | 07009 |
| CEDAR HILL | TX | 0 | 8 | 8 | 75104 |
| Cedar Hill | TX | 98 | 76 | 182 | 75104 |
| Cedar Park | TX | 3 | 35 | 54 | 78613 |
| Cedar Rapids | IA | 0 | 1 | 1 | 52402 |
| Cedarhurst | NY | 0 | 1 | 1 | 11516 |
| CELINA | TX | 0 | 5 | 5 | 75009 |
| Celina | TX | 60 | 20 | 82 | 75009 |
| Center | MO | 0 | 1 | 2 | 63436 |
| Center | TX | 0 | 13 | 13 | 75935 |
| Center Line | MI | 2 | 1 | 3 | 48015 |
| Centerville | TX | 0 | 15 | 15 | 75833 |
| Central City | KY | 0 | 2 | 2 | 42330 |
| Chandler | AZ | 1 | 5 | 6 | 85286,85224,85248 |
| Channing | TX | 0 | 14 | 14 | 79018 |
| Charleston | SC | 0 | 1 | 2 | 29401,29406 |
| Charlestown | IN | 0 | 2 | 6 | 47111 |
| Charlotte | NC | 0 | 1 | 1 | 28202 |
| Chatham | NJ | 0 | 1 | 1 | 07928 |
| Chattanooga | TN | 3 | 3 | 7 | 37404,37421,37408,37405 |
| Chehalis | WA | 0 | 1 | 1 | 98532 |
| Chelsea | MI | 0 | 1 | 1 | 48118 |
| Cherry Hill | NJ | 1 | 2 | 3 | 08003,08034 |
| Chesterfield | MO | 1 | 1 | 2 | 63005 |
| Chicago | IL | 3 | 8 | 18 | 60653,60646,60604,60621,60625,60631,60640,60649,60611,60603,60612,60674,60607 |
| Childress | TX | 0 | 16 | 16 | 79201 |
| Cibolo | TX | 0 | 9 | 10 | 78108 |
| Cicero | IN | 0 | 1 | 1 | 46034 |
| Cincinnati | OH | 3 | 1 | 5 | 45219,45211,45208,45230,45236 |
| Clarendon | TX | 0 | 14 | 14 | 79226 |
| Clark | NJ | 0 | 1 | 1 | 07066 |
| Clarkson | KY | 0 | 2 | 2 | 42726 |
| Clarksville | IN | 0 | 3 | 3 | 47129 |
| Clarksville | TX | 0 | 14 | 14 | 75426 |
| Claude | TX | 0 | 14 | 14 | 79019 |
| Clayton | GA | 0 | 1 | 1 | 30525 |
| Clayton | NC | 1 | 0 | 1 | 27527 |
| Clearwater | FL | 0 | 1 | 1 | 33763 |
| Cleburne | TX | 26 | 23 | 56 | 76033 |
| Clermont | FL | 0 | 1 | 1 | 34711 |
| Cleveland | OH | 0 | 3 | 3 | 44115,44141,44143 |
| Cleveland | TX | 0 | 4 | 4 | 77327 |
| Clifton | NJ | 0 | 1 | 2 | 07013 |
| Clute | TX | 0 | 1 | 1 | 77531 |
| Clyde | TX | 1 | 1 | 2 | 79510 |
| Coeur D Alene | ID | 0 | 1 | 1 | 83814 |
| Colchester | IL | 0 | 1 | 1 | 62326 |
| Coldspring | TX | 0 | 13 | 13 | 77331 |
| Colebrook | NH | 1 | 0 | 1 | 03576 |
| Coleman | TX | 0 | 14 | 14 | 76834 |
| College Station | TX | 6 | 53 | 63 | 77840,77845 |
| COLLEYVILLE | TX | 0 | 5 | 5 | 76034 |
| Colleyville | TX | 75 | 32 | 110 | 76034 |
| COLONY | TX | 0 | 1 | 1 | 75056 |
| Colorado City | TX | 0 | 14 | 14 | 79512 |
| Columbia | IL | 0 | 1 | 1 | 62236 |
| Columbia | MD | 0 | 1 | 1 | 21046 |
| Columbia | SC | 0 | 4 | 7 | 29210,29201,29206,29212,29223 |
| Columbia | TN | 0 | 1 | 1 | 38401 |
| Columbus | GA | 0 | 1 | 2 | 31904,31901 |
| Columbus | OH | 1 | 5 | 6 | 43240,43228,43212,43085,43235 |
| Columbus | TX | 0 | 14 | 14 | 78934 |
| Colville | WA | 0 | 1 | 3 | 99114 |
| Comanche | TX | 0 | 18 | 18 | 76442 |
| Commerce | TX | 8 | 4 | 13 | 75428 |
| Concord | NH | 1 | 1 | 2 | 03301 |
| Conley | GA | 0 | 1 | 1 | 30288 |
| Conroe | TX | 5 | 49 | 75 | 77304,77384,77301,77385,77303 |
| Converse | TX | 0 | 6 | 6 | 78109 |
| Conway | AR | 0 | 1 | 1 | 72034 |
| Conway | SC | 0 | 1 | 1 | 29526 |
| Cooper | TX | 1 | 15 | 16 | 75432 |
| COPPELL | TX | 0 | 7 | 7 | 75019 |
| Coppell | TX | 112 | 50 | 167 | 75019 |
| Copperas Cove | TX | 6 | 8 | 19 | 76522 |
| Corbin | KY | 0 | 3 | 54 | 40701 |
| Corinth | MS | 0 | 1 | 1 | 38834 |
| CORINTH | TX | 0 | 4 | 4 | 76210 |
| Corinth | TX | 3 | 2 | 5 | 76208 |
| Corpus Christi | TX | 4 | 45 | 86 | 78413,78404,78411,78415,78412,78410,78414,78405,78401,78416,78418 |
| Corsicana | TX | 29 | 35 | 68 | 75110 |
| Corydon | IN | 0 | 2 | 10 | 47112 |
| Cottonwood | AZ | 1 | 0 | 1 | 86326 |
| Cotulla | TX | 0 | 14 | 14 | 78014 |
| Covington | KY | 0 | 1 | 1 | 41011 |
| Covington | WA | 0 | 1 | 1 | 98042 |
| CRANDALL | TX | 0 | 1 | 1 | 75114 |
| Crandall | TX | 2 | 2 | 4 | 75114 |
| Crane | TX | 0 | 14 | 14 | 79731 |
| Crestwood | KY | 0 | 2 | 4 | 40014 |
| Crittenden | KY | 0 | 1 | 1 | 41030 |
| Crockett | TX | 0 | 13 | 13 | 75835 |
| Crosby | TX | 0 | 3 | 3 | 77532 |
| Crosbyton | TX | 0 | 14 | 14 | 79322 |
| CROSS ROADS | TX | 0 | 1 | 1 | 76227 |
| Cross Roads | TX | 13 | 4 | 17 | 76227 |
| CROSSROADS | TX | 0 | 1 | 1 | 76227 |
| Crowell | TX | 0 | 14 | 14 | 79227 |
| Crowley | TX | 1 | 6 | 8 | 76036 |
| Crown Point | IN | 0 | 2 | 3 | 46307 |
| Crp Christi | TX | 0 | 1 | 1 | 78408 |
| Crystal City | TX | 0 | 14 | 14 | 78839 |
| Crystal Lake | IL | 0 | 1 | 1 | 60014 |
| Crystal River | FL | 0 | 1 | 1 | 34429 |
| Cuero | TX | 0 | 15 | 18 | 77954 |
| Cullman | AL | 1 | 0 | 1 | 35055 |
| Cumming | GA | 0 | 2 | 4 | 30040,30041 |
| Cypress | TX | 11 | 52 | 100 | 77429,77433 |
| Dacula | GA | 0 | 2 | 2 | 30019 |
| Daingerfield | TX | 0 | 13 | 13 | 75638 |
| Dalhart | TX | 0 | 14 | 14 | 79022 |
| Dallas | GA | 0 | 2 | 12 | 30157,30132 |
| DALLAS | TX | 0 | 222 | 222 | 75228,75216,75248,75207,75212,75204,75225,75230,75287,75254,75218,75246,75211,75214,75217,75235,75233,75252,75202,75251,75209,75240,75205,75237,75231,75241,75219,75220,75206,75390,75234,75238,75232,75243,75227,75224,75210,75201,75203,75215,75244,75229,75208,75249,75236 |
| Dallas | TX | 5627 | 901 | 9181 | 75243,75248,75235,75246,75218,75231,75237,75230,75220,75211,75216,75244,75390,75204,75234,75208,75206,75225,75203,75207,75252,75209,75201,75224,75251,75232,75226,75228,75238,75212,75240,75247,75202,77357,75254,75219,75217,75214,75233,75229,75205,75270,75287,75210,75227,75249,75320,75215,75392,75241,75373,75223,75236,75284,75267 |
| Dalton | GA | 0 | 1 | 1 | 30720 |
| Dalworthington Gardens | TX | 1 | 0 | 1 | 76013 |
| Danville | KY | 0 | 2 | 2 | 40422 |
| Davenport | FL | 0 | 1 | 1 | 33837 |
| Davie | FL | 0 | 1 | 1 | 33328 |
| Davison | MI | 2 | 0 | 2 | 48423 |
| Dawson Springs | KY | 0 | 2 | 2 | 42408 |
| Dayton | OH | 1 | 0 | 1 | 45459 |
| Daytona Beach | FL | 0 | 2 | 2 | 32117,32114 |
| Dearborn | MI | 6 | 2 | 8 | 48120 |
| Dearing | GA | 0 | 1 | 1 | 30808 |
| Decatur | GA | 1 | 3 | 4 | 30030 |
| Decatur | TX | 19 | 33 | 78 | 76234 |
| Deer Park | TX | 0 | 3 | 3 | 77536 |
| Deer Park | WA | 0 | 1 | 1 | 99006 |
| Dekalb | IL | 0 | 1 | 2 | 60115 |
| Del City | OK | 1 | 0 | 1 | 73115 |
| Del Rio | TX | 2 | 22 | 24 | 78840 |
| Delaware | OH | 1 | 0 | 1 | 43015 |
| Deming | NM | 0 | 1 | 1 | 88030 |
| Denison | TX | 34 | 26 | 80 | 75020 |
| DENTON | TX | 0 | 27 | 27 | 76201,76210,76205,76208,76209 |
| Denton | TX | 434 | 174 | 737 | 76201,76205,76210,76207,76208,76203,76209 |
| Denville | NJ | 0 | 1 | 1 | 07834 |
| Des Moines | IA | 1 | 1 | 2 | 50309 |
| Des Plaines | IL | 0 | 1 | 1 | 60018 |
| DESOTO | TX | 0 | 11 | 11 | 75115 |
| Desoto | TX | 114 | 78 | 206 | 75115 |
| Detroit | MI | 0 | 1 | 1 | 48226 |
| Devine | TX | 0 | 2 | 2 | 78016 |
| Dickens | TX | 0 | 14 | 14 | 79229 |
| Dickinson | TX | 0 | 5 | 5 | 77539 |
| Dimmitt | TX | 0 | 14 | 14 | 79027 |
| Dinero | TX | 0 | 4 | 4 | 78350 |
| Donna | TX | 0 | 2 | 2 | 78537 |
| Doss | TX | 0 | 4 | 4 | 78618 |
| Dothan | AL | 1 | 0 | 1 | 36303 |
| Douglasville | GA | 0 | 1 | 31 | 30134,30135 |
| Dover | DE | 0 | 1 | 1 | 19904 |
| Dripping Springs | TX | 2 | 4 | 6 | 78620 |
| Dublin | GA | 0 | 1 | 3 | 31021 |
| Dublin | TX | 0 | 1 | 1 | 76446 |
| Duluth | GA | 0 | 1 | 1 | 30097 |
| Dumas | TX | 0 | 15 | 15 | 79029 |
| Dumont | NJ | 0 | 1 | 1 | 07628 |
| DUNCANVILLE | TX | 0 | 7 | 7 | 75137,75116 |
| Duncanville | TX | 63 | 44 | 112 | 75116,75137 |
| Dupont | WA | 0 | 1 | 1 | 98327 |
| Durant | OK | 2 | 2 | 4 | 74701 |
| Durham | NC | 0 | 2 | 3 | 27713,27703 |
| Dyer | IN | 0 | 1 | 2 | 46311 |
| Dyess AFB | TX | 0 | 1 | 1 | 79607 |
| Eagle Pass | TX | 0 | 16 | 16 | 78852 |
| Early | TX | 0 | 15 | 15 | 76802 |
| Easley | SC | 1 | 0 | 1 | 29642 |
| East Brunswick | NJ | 0 | 1 | 1 | 08816 |
| East Hanover | NJ | 0 | 1 | 1 | 07936 |
| East Hartford | CT | 0 | 1 | 1 | 06108 |
| East Rutherford | NJ | 1 | 0 | 1 | 07073 |
| East Wenatchee | WA | 0 | 1 | 1 | 98802 |
| Eastland | TX | 0 | 16 | 16 | 76448 |
| Eastsound | WA | 0 | 1 | 1 | 98245 |
| Ecleto | TX | 0 | 4 | 4 | 78111 |
| Ector | TX | 1 | 0 | 1 | 75439 |
| Eddyville | KY | 0 | 2 | 2 | 42038 |
| Edinburg | TX | 7 | 10 | 22 | 78539,78542 |
| Edison | NJ | 3 | 1 | 4 | 08837,08820 |
| Edmond | OK | 1 | 1 | 2 | 73034,73013 |
| Edmonds | WA | 0 | 1 | 3 | 98020 |
| Edna | TX | 0 | 15 | 15 | 77957 |
| Edwardsville | IL | 0 | 1 | 1 | 62025 |
| El Campo | TX | 0 | 2 | 2 | 77437 |
| El Paso | TX | 19 | 62 | 202 | 79925,79932,79912,79936,79902,79938,79915,79907,79905,79924,79922,79906,79904,79935,79903,79934,79928,79911,79927,79901 |
| Eldorado | TX | 0 | 14 | 14 | 76936 |
| Elgin | IL | 0 | 1 | 2 | 60123,60124 |
| Elgin | TX | 0 | 2 | 2 | 78621 |
| Elizabethtown | KY | 0 | 2 | 68 | 42701 |
| Elk | WA | 0 | 1 | 1 | 99009 |
| Elkin | NC | 0 | 1 | 1 | 28621 |
| Elmhurst | NY | 0 | 1 | 1 | 11373 |
| Elmwood Park | NJ | 0 | 1 | 3 | 07407 |
| Elsa | TX | 1 | 0 | 1 | 78543 |
| Emory | TX | 7 | 16 | 25 | 75440 |
| Encino | TX | 0 | 3 | 3 | 78353 |
| Ennis | TX | 7 | 10 | 18 | 75119 |
| Enterprise | AL | 1 | 0 | 1 | 36330 |
| Erie | PA | 1 | 0 | 1 | 16565 |
| Espanola | NM | 0 | 1 | 1 | 87532 |
| EULESS | TX | 0 | 7 | 7 | 76039,76040 |
| Euless | TX | 96 | 49 | 149 | 76040,76039 |
| Evans | GA | 0 | 1 | 6 | 30809 |
| Evanston | IL | 0 | 1 | 1 | 60202 |
| Evansville | IN | 0 | 3 | 23 | 47712,47714,47708,47725,47710 |
| Everett | WA | 0 | 1 | 7 | 98208,98201 |
| Evergreen Park | IL | 1 | 0 | 1 | 60805 |
| Everson | WA | 0 | 1 | 1 | 98247 |
| Fair Lawn | NJ | 0 | 1 | 1 | 07410 |
| Fairfield | TX | 0 | 15 | 15 | 75840 |
| Fairmont | WV | 0 | 1 | 1 | 26554 |
| Fairview | TX | 17 | 3 | 23 | 75069 |
| Falfurrias | TX | 0 | 14 | 14 | 78355 |
| FARMERS BRANCH | TX | 0 | 4 | 4 | 75234,75244 |
| Farmers Branch | TX | 18 | 7 | 25 | 75234,75244 |
| FARMERS BRNCH | TX | 0 | 1 | 1 | 75234 |
| FARMERSVILLE | TX | 0 | 2 | 2 | 75442 |
| Farmersville | TX | 9 | 9 | 20 | 75442 |
| Farmington | MO | 0 | 1 | 1 | 63640 |
| Farmington | NM | 0 | 1 | 1 | 87402 |
| Farwell | TX | 0 | 14 | 14 | 79325 |
| FATE | TX | 0 | 1 | 1 | 75189 |
| Fate | TX | 5 | 1 | 6 | 75189 |
| Fayetteville | AR | 0 | 2 | 2 | 72703 |
| Fayetteville | GA | 0 | 2 | 2 | 30214 |
| Federal Way | WA | 0 | 1 | 3 | 98003 |
| Fenton | MO | 0 | 1 | 1 | 63026 |
| Flagstaff | AZ | 1 | 2 | 3 | 86001 |
| Flint | TX | 0 | 1 | 1 | 75762 |
| Florence | KY | 0 | 1 | 1 | 41042 |
| Florence | SC | 0 | 1 | 1 | 29501 |
| Floresville | TX | 0 | 20 | 21 | 78114 |
| FLOWER MOUND | TX | 0 | 17 | 17 | 75028,75022 |
| Flower Mound | TX | 236 | 94 | 370 | 75028,75022,75077 |
| Flowermound | TX | 7 | 3 | 10 | 75028 |
| Flowery Branch | GA | 1 | 0 | 1 | 30542 |
| Flowood | MS | 0 | 1 | 1 | 39232 |
| Floydada | TX | 0 | 14 | 14 | 79235 |
| Floyds Knobs | IN | 0 | 2 | 6 | 47119 |
| Flushing | NY | 0 | 1 | 4 | 11355,11354 |
| Foley | AL | 0 | 1 | 1 | 36535 |
| Forest Hill | TX | 2 | 0 | 2 | 76119 |
| FORNEY | TX | 0 | 9 | 9 | 75126 |
| Forney | TX | 86 | 41 | 138 | 75126 |
| Fort Davis | TX | 0 | 14 | 14 | 79734 |
| Fort Gordon | GA | 0 | 1 | 1 | 30905 |
| Fort Hood | TX | 0 | 1 | 1 | 76549 |
| Fort Lauderdale | FL | 1 | 4 | 7 | 33308,33317,33316,33326,33324 |
| Fort Myers | FL | 1 | 1 | 3 | 33905,33901 |
| Fort Pierce | FL | 0 | 1 | 1 | 34950 |
| Fort Smith | AR | 0 | 2 | 2 | 72903 |
| Fort Stockton | TX | 1 | 15 | 16 | 79735 |
| Fort Thomas | KY | 0 | 1 | 1 | 41075 |
| Fort Walton Beach | FL | 0 | 1 | 1 | 32547 |
| FORT WORTH | TX | 0 | 35 | 35 | 76118,76137,76244,76104,76177,76148,76120,76180,76155 |
| Fort Worth | TX | 698 | 318 | 1677 | 76177,76107,76104,76132,76118,76111,76109,76102,76103,76116,76120,76131,76137,76123,76105,76244,76179,76106,76108,76148,76135,76115,76126,76110,76164,76119,76133,76140,76114,76112,76134,76155 |
| Frankfort | KY | 0 | 2 | 4 | 40601 |
| Franklin | TN | 0 | 1 | 1 | 37064 |
| Franklin | TX | 0 | 15 | 15 | 77856 |
| Fredericksbrg | TX | 1 | 0 | 1 | 78624 |
| Fredericksburg | TX | 0 | 23 | 24 | 78624 |
| Freeland | WA | 0 | 1 | 1 | 98249 |
| Freeport | TX | 0 | 1 | 1 | 77541 |
| Fremont | CA | 0 | 1 | 1 | 94538 |
| Fresno | CA | 0 | 2 | 2 | 93720 |
| Friday Harbor | WA | 0 | 1 | 1 | 98250 |
| Friendswood | TX | 2 | 13 | 18 | 77546 |
| FRISCO | TX | 0 | 48 | 48 | 75034,75036,75035,75033 |
| Frisco | TX | 875 | 278 | 1348 | 75034,75035,75033,75036 |
| Ft Mitchell | KY | 0 | 1 | 1 | 41017 |
| Ft Worth | TX | 1 | 1 | 3 | 76119,76107 |
| Fulton | MO | 1 | 0 | 1 | 65251 |
| Fulton | TX | 0 | 4 | 4 | 78358 |
| Gail | TX | 0 | 14 | 14 | 79738 |
| Gainesville | TX | 27 | 35 | 67 | 76240 |
| Gaithersburg | MD | 0 | 1 | 1 | 20878 |
| Galveston | TX | 0 | 16 | 16 | 77550,77551 |
| Garden City | NY | 0 | 1 | 1 | 11530 |
| Garden City | TX | 0 | 14 | 14 | 79739 |
| GARLAND | TX | 0 | 35 | 35 | 75040,75041,75042,75044,75043 |
| Garland | TX | 291 | 166 | 506 | 75041,75040,75044,75042,75043 |
| Gary | IN | 0 | 1 | 1 | 46404 |
| Gatesville | TX | 0 | 18 | 18 | 76528 |
| George West | TX | 0 | 14 | 14 | 78022 |
| Georgetown | KY | 0 | 2 | 4 | 40324 |
| Georgetown | TX | 7 | 40 | 56 | 78628,78626,78633 |
| Giddings | TX | 0 | 15 | 15 | 78942 |
| Gig Harbor | WA | 0 | 1 | 8 | 98335,98332 |
| Gilbert | AZ | 1 | 4 | 9 | 85296,85295,85297 |
| Gilmer | TX | 0 | 14 | 14 | 75644 |
| Gilroy | CA | 0 | 1 | 1 | 95020 |
| Glen Allen | VA | 0 | 1 | 1 | 23060 |
| Glen Burnie | MD | 0 | 1 | 1 | 21061 |
| Glen Rose | TX | 0 | 16 | 16 | 76043 |
| Glendale | AZ | 0 | 2 | 7 | 85302,85305,85308,85307 |
| Glenview | IL | 0 | 1 | 1 | 60025 |
| Glenwood | IL | 0 | 1 | 1 | 60425 |
| Golden | CO | 0 | 1 | 1 | 80401 |
| Golden | IL | 0 | 1 | 2 | 62339 |
| Goldsboro | NC | 1 | 0 | 1 | 27530 |
| Goldthwaite | TX | 0 | 15 | 15 | 76844 |
| Goliad | TX | 0 | 14 | 14 | 77963 |
| Gonzales | TX | 0 | 15 | 20 | 78629 |
| Goodyear | AZ | 0 | 1 | 2 | 85395,85338 |
| Graham | TX | 1 | 17 | 19 | 76450 |
| Granbury | TX | 17 | 42 | 66 | 76048,76049 |
| GRAND PRAIRIE | TX | 0 | 23 | 23 | 75051,75050,75052 |
| Grand Prairie | TX | 174 | 95 | 292 | 75052,75051,75050,75053,75054 |
| Grand Rapids | MI | 1 | 2 | 3 | 49546,49503 |
| Grandview | MO | 0 | 1 | 1 | 64030 |
| Grants | NM | 0 | 1 | 1 | 87020 |
| GRAPEVINE | TX | 0 | 11 | 11 | 76051 |
| Grapevine | TX | 179 | 82 | 280 | 76051 |
| Greensboro | GA | 0 | 2 | 3 | 30642 |
| Greensburg | KY | 0 | 2 | 2 | 42743 |
| Greenville | SC | 0 | 4 | 6 | 29615,29609,29607 |
| GREENVILLE | TX | 0 | 9 | 9 | 75401,75402 |
| Greenville | TX | 186 | 96 | 305 | 75402,75401 |
| Greenwood | IN | 0 | 1 | 1 | 46143 |
| Greer | SC | 0 | 1 | 1 | 29650 |
| Griffin | GA | 0 | 2 | 15 | 30224,30223 |
| Groesbeck | TX | 1 | 16 | 17 | 76642 |
| Groveton | TX | 1 | 14 | 15 | 75845 |
| Grovetown | GA | 0 | 1 | 9 | 30813 |
| Gun Barrel City | TX | 10 | 5 | 15 | 75156 |
| Gun Barrel Cy | TX | 0 | 1 | 1 | 75156 |
| GUNTER | TX | 0 | 1 | 1 | 75058 |
| Gunter | TX | 2 | 0 | 2 | 75058 |
| Guntersville | AL | 1 | 0 | 1 | 35976 |
| Guthrie | TX | 0 | 13 | 13 | 79236 |
| Hallettsville | TX | 0 | 17 | 17 | 77964 |
| HALTOM CITY | TX | 0 | 1 | 1 | 76137 |
| Haltom City | TX | 5 | 5 | 10 | 76117,76137,76148 |
| Hamilton | TX | 0 | 15 | 15 | 76531 |
| Hampton | GA | 0 | 1 | 1 | 30228 |
| Hannibal | MO | 0 | 1 | 6 | 63401 |
| Harker Heights | TX | 2 | 14 | 17 | 76548 |
| Harlingen | TX | 4 | 32 | 37 | 78552,78550 |
| Harrisburg | PA | 0 | 1 | 1 | 17101 |
| Harvey | IL | 0 | 1 | 1 | 60426 |
| Haskell | TX | 0 | 1 | 1 | 79521 |
| Haslet | TX | 6 | 5 | 13 | 76052 |
| Hattiesburg | MS | 0 | 1 | 1 | 39402 |
| Hazard | KY | 0 | 2 | 2 | 41701 |
| Hazelwood | MO | 0 | 1 | 1 | 63042 |
| Hazlet | NJ | 0 | 1 | 1 | 07730 |
| HEATH | TX | 0 | 1 | 1 | 75032 |
| Heath | TX | 6 | 1 | 7 | 75032 |
| Hebbronville | TX | 0 | 14 | 14 | 78361 |
| Helotes | TX | 0 | 5 | 5 | 78023 |
| Hemet | CA | 0 | 1 | 1 | 92544 |
| Hemphill | TX | 0 | 13 | 13 | 75948 |
| Hempstead | TX | 0 | 13 | 13 | 77445 |
| Henderson | TX | 0 | 18 | 19 | 75652,75654 |
| Hendersonville | TN | 0 | 1 | 1 | 37075 |
| Henrietta | TX | 0 | 14 | 14 | 76365 |
| Hephzibah | GA | 0 | 1 | 1 | 30815 |
| Hereford | TX | 0 | 15 | 15 | 79045 |
| Hewitt | TX | 0 | 2 | 2 | 76643 |
| Hialeah | FL | 2 | 1 | 4 | 33014,33016,33012,33015 |
| HICKORY CREEK | TX | 0 | 1 | 1 | 75065 |
| Hickory Creek | TX | 4 | 5 | 9 | 75065 |
| Hico | TX | 0 | 1 | 1 | 76457 |
| Higginsville | MO | 0 | 1 | 1 | 64037 |
| Highland | IL | 1 | 0 | 1 | 62249 |
| HIGHLAND VILLAGE | TX | 0 | 2 | 2 | 75077 |
| Highland Village | TX | 3 | 2 | 5 | 75077 |
| Hillsboro | TX | 1 | 21 | 23 | 76645 |
| Hiram | GA | 0 | 1 | 17 | 30141 |
| Hoboken | NJ | 0 | 1 | 1 | 07030 |
| Hodgenville | KY | 0 | 2 | 2 | 42748 |
| Hogansville | GA | 0 | 1 | 1 | 30230 |
| Holly Springs | GA | 0 | 1 | 3 | 30114 |
| Hollywood | FL | 3 | 3 | 9 | 33024,33027,33029,33021 |
| Holmdel | NJ | 3 | 0 | 3 | 07733 |
| Hondo | TX | 0 | 17 | 17 | 78861 |
| Honey Grove | TX | 0 | 1 | 1 | 75446 |
| Honolulu | HI | 0 | 1 | 1 | 96817 |
| Hoover | AL | 1 | 0 | 1 | 35244 |
| Hopkinsville | KY | 0 | 2 | 10 | 42240 |
| Horizon City | TX | 0 | 4 | 4 | 79928 |
| Horse Cave | KY | 1 | 0 | 1 | 42749 |
| Horsham | PA | 0 | 1 | 1 | 19044 |
| Hot Springs National Park | AR | 0 | 1 | 1 | 71913 |
| Hot Springs Village | AR | 0 | 1 | 1 | 71909 |
| Houston | TX | 72 | 149 | 778 | 77056,77095,77069,77058,77061,77042,77080,77008,77070,77037,77082,77031,77087,77079,77096,77064,77018,77055,77084,77054,77030,77074,77098,77090,77024,77005,77002,77081,77062,77027,77049,77077,77065,77013,77057,77039,77036,77073,77075,77032,77004,77015,77089,77040,77044,77063,77094,77023,77019,77068,77022,77043,77086,77099,77021,77071,77028,77034,77026,77204,77006,77011,77009,77047,77025,77060,77041,77085,77038,77017,77092,77072,77045,77093,77051,77007,77014,77088,77029,77076,77083,77035,77020,77067,77003 |
| HUDSON | OH | 0 | 1 | 1 | 44236 |
| Hudson Oaks | TX | 1 | 0 | 1 | 76087 |
| Humble | TX | 9 | 44 | 68 | 77346,77338,77396,77339 |
| Hummelstown | PA | 0 | 1 | 1 | 17036 |
| Huntley | IL | 0 | 1 | 1 | 60142 |
| Huntsville | AL | 0 | 1 | 1 | 35806 |
| Huntsville | TX | 1 | 20 | 24 | 77320,77340 |
| HURST | TX | 0 | 10 | 10 | 76053,76054 |
| Hurst | TX | 91 | 65 | 166 | 76053,76054 |
| Hutchins | TX | 1 | 1 | 2 | 75141 |
| Hutto | TX | 0 | 6 | 7 | 78634 |
| Idabel | OK | 0 | 1 | 1 | 74745 |
| Independence | MO | 0 | 2 | 3 | 64055,64057 |
| Indianapolis | IN | 1 | 8 | 15 | 46204,46290,46250,46278,46260,46222,46203,46205,46241 |
| Indianola | IA | 0 | 1 | 1 | 50125 |
| Irvine | KY | 0 | 2 | 4 | 40336 |
| IRVING | TX | 0 | 45 | 45 | 75061,75062,75063,75060,75038,75039 |
| Irving | TX | 571 | 217 | 900 | 75039,75062,75061,75038,75063,75060 |
| Italy | TX | 0 | 1 | 1 | 76651 |
| Itasca | IL | 0 | 1 | 1 | 60143 |
| Jacksboro | TX | 0 | 14 | 14 | 76458 |
| Jackson | CA | 0 | 1 | 1 | 95642 |
| Jackson | GA | 0 | 1 | 1 | 30233 |
| Jackson | MO | 0 | 1 | 1 | 63755 |
| Jackson | MS | 0 | 1 | 1 | 39211 |
| Jackson | NJ | 3 | 0 | 3 | 08527 |
| Jackson | TN | 0 | 1 | 1 | 38305 |
| Jackson Heights | NY | 0 | 1 | 1 | 11372 |
| Jacksonville | FL | 1 | 4 | 7 | 32216,32207,32258,32220,32209 |
| Jacksonville | IL | 0 | 1 | 1 | 62650 |
| Jacksonville | TX | 0 | 4 | 4 | 75766 |
| Jamaica | NY | 0 | 1 | 1 | 11432 |
| Jasper | GA | 0 | 1 | 1 | 30143 |
| Jasper | TX | 0 | 16 | 16 | 75951 |
| Jayton | TX | 0 | 14 | 14 | 79528 |
| Jbsa Ft Sam Houston | TX | 0 | 1 | 1 | 78234 |
| Jbsa Lackland | TX | 0 | 1 | 1 | 78236 |
| Jefferson | TX | 0 | 13 | 13 | 75657 |
| Jefferson City | MO | 0 | 1 | 1 | 65109 |
| Jefferson City | TN | 1 | 0 | 1 | 37760 |
| Jeffersonville | IN | 0 | 2 | 3 | 47130 |
| Jersey City | NJ | 0 | 3 | 4 | 07306,07302 |
| Jersey Village | TX | 1 | 3 | 4 | 77065,77040 |
| Jersey Vlg | TX | 2 | 0 | 2 | 77040 |
| Johns Creek | GA | 0 | 1 | 1 | 30097 |
| Johnson City | TN | 0 | 1 | 1 | 37615 |
| Johnson City | TX | 0 | 15 | 15 | 78636 |
| Joliet | IL | 1 | 0 | 1 | 60431 |
| Joplin | MO | 0 | 2 | 4 | 64801,64804 |
| Jourdanton | TX | 1 | 17 | 18 | 78026 |
| Junction | TX | 0 | 15 | 15 | 76849 |
| Juneau | AK | 0 | 1 | 1 | 99801 |
| JUSTIN | TX | 0 | 1 | 1 | 76247 |
| Justin | TX | 13 | 8 | 24 | 76247 |
| Kahoka | MO | 0 | 1 | 1 | 63445 |
| Kalama | WA | 0 | 1 | 1 | 98625 |
| Kansas City | MO | 0 | 6 | 12 | 64153,64108,64120,64111,64132,64139,64105,64131 |
| Karnes City | TX | 0 | 14 | 14 | 78118 |
| Katy | TX | 11 | 46 | 101 | 77449,77494,77450,77493 |
| Kaufman | TX | 20 | 30 | 64 | 75142 |
| Kearney | NE | 1 | 0 | 1 | 68845 |
| Keene | TX | 0 | 1 | 1 | 76059 |
| KELLER | TX | 0 | 12 | 12 | 76248 |
| Keller | TX | 286 | 119 | 448 | 76248,76244 |
| Kemah | TX | 0 | 4 | 4 | 77565 |
| Kemp | TX | 0 | 1 | 1 | 75143 |
| Kenmore | WA | 0 | 1 | 1 | 98028 |
| Kennesaw | GA | 0 | 2 | 17 | 30144,30152 |
| Kennewick | WA | 0 | 1 | 2 | 99336 |
| Kent | OH | 1 | 0 | 1 | 44240 |
| Keokuk | IA | 0 | 1 | 4 | 52632 |
| Kermit | TX | 0 | 14 | 14 | 79745 |
| Kerrville | TX | 1 | 28 | 30 | 78028 |
| Kew Gardens | NY | 0 | 1 | 1 | 11415 |
| Kilgore | TX | 0 | 2 | 2 | 75662 |
| Killeen | TX | 23 | 16 | 45 | 76549,76542,76543,76541 |
| King Of Prussia | PA | 0 | 1 | 1 | 19406 |
| Kingsville | TX | 0 | 18 | 18 | 78363 |
| Kingwood | TX | 1 | 26 | 35 | 77339,77345 |
| Kirkland | WA | 2 | 1 | 3 | 98033,98034 |
| Kirksville | MO | 0 | 1 | 1 | 63501 |
| Kirkwood | MO | 0 | 1 | 1 | 63122 |
| Kissimmee | FL | 1 | 0 | 3 | 34758,34744 |
| Knoxville | TN | 0 | 3 | 3 | 37921,37909,37923 |
| Kountze | TX | 0 | 13 | 13 | 77625 |
| Krugerville | TX | 2 | 1 | 3 | 76227 |
| KRUM | TX | 0 | 1 | 1 | 76249 |
| Krum | TX | 1 | 1 | 2 | 76249 |
| Kyle | TX | 1 | 19 | 25 | 78640 |
| La Grange | KY | 0 | 2 | 34 | 40031 |
| La Grange | MO | 0 | 1 | 1 | 63448 |
| La Grange | TX | 0 | 16 | 16 | 78945 |
| La Marque | TX | 0 | 4 | 4 | 77568 |
| La Porte | TX | 0 | 4 | 4 | 77571 |
| La Vernia | TX | 0 | 1 | 4 | 78121 |
| Lacey | WA | 0 | 1 | 4 | 98503 |
| Lafayette | LA | 0 | 1 | 1 | 70508 |
| Lagrange | GA | 0 | 1 | 27 | 30240,30241 |
| Lake Dallas | TX | 10 | 3 | 13 | 75065 |
| Lake Jackson | TX | 16 | 9 | 25 | 77566 |
| Lake Stevens | WA | 0 | 1 | 1 | 98258 |
| Lake Worth | FL | 1 | 1 | 2 | 33460 |
| Lake Worth | TX | 5 | 1 | 6 | 76135 |
| Lake Zurich | IL | 0 | 1 | 1 | 60047 |
| Lakeway | TX | 1 | 0 | 1 | 78734 |
| Lakewood | NJ | 0 | 1 | 1 | 08701 |
| Lakewood | OH | 0 | 1 | 1 | 44107 |
| Lakewood | WA | 0 | 1 | 3 | 98499,98498 |
| Lamesa | TX | 0 | 14 | 14 | 79331 |
| Lampasas | TX | 0 | 17 | 17 | 76550 |
| Lancaster | NH | 1 | 0 | 1 | 03584 |
| Lancaster | PA | 1 | 0 | 1 | 17601 |
| LANCASTER | TX | 0 | 7 | 7 | 75146 |
| Lancaster | TX | 25 | 21 | 51 | 75146 |
| LANTANA | TX | 0 | 3 | 3 | 76226 |
| Laredo | TX | 4 | 46 | 56 | 78041,78046,78045,78043 |
| Largo | FL | 0 | 1 | 1 | 33770 |
| Las Cruces | NM | 0 | 3 | 3 | 88011 |
| Las Vegas | NV | 2 | 2 | 5 | 89169,89104,89121,89109,89128 |
| Laurel | MD | 0 | 1 | 1 | 20707 |
| Lavon | TX | 3 | 2 | 5 | 75166 |
| Lawrenceville | GA | 2 | 2 | 5 | 30045,30043,30046,30044 |
| Lawton | OK | 0 | 2 | 2 | 73505 |
| League City | TX | 1 | 30 | 32 | 77573 |
| Leakey | TX | 0 | 14 | 14 | 78873 |
| Leander | TX | 0 | 10 | 13 | 78641,78628 |
| Leawood | KS | 0 | 1 | 1 | 66209 |
| Lebanon | KY | 0 | 2 | 2 | 40033 |
| Lebanon | MO | 0 | 1 | 7 | 65536 |
| Lebanon | TN | 0 | 1 | 1 | 37087 |
| Ledgewood | NJ | 0 | 1 | 1 | 07852 |
| LEES SUMMIT | MO | 0 | 1 | 1 | 64086 |
| Lees Summit | MO | 0 | 1 | 2 | 64086 |
| Leesburg | FL | 0 | 1 | 1 | 34788 |
| Lenexa | KS | 0 | 1 | 1 | 66215 |
| Lenorah | TX | 0 | 3 | 3 | 79749 |
| LEONARD | TX | 0 | 1 | 1 | 75452 |
| Leonard | TX | 3 | 4 | 7 | 75452 |
| Levelland | TX | 0 | 16 | 16 | 79336 |
| LEWISVILLE | TX | 0 | 16 | 16 | 75067,75056,75057,75077,75028 |
| Lewisville | TX | 286 | 146 | 472 | 75057,75067,75056,75077 |
| Lexington | KY | 0 | 3 | 122 | 40503,40517,40513,40509,40511,40536,40504,40515 |
| Lexington | SC | 1 | 1 | 3 | 29072 |
| Liberty | TX | 0 | 16 | 16 | 77575 |
| Liberty Lake | WA | 0 | 1 | 1 | 99019 |
| Lindale | TX | 1 | 3 | 4 | 75771 |
| Linden | TX | 0 | 13 | 13 | 75563 |
| Lipscomb | TX | 0 | 14 | 14 | 79056 |
| LITTLE ELM | TX | 0 | 5 | 5 | 75068,76227 |
| Little Elm | TX | 40 | 16 | 57 | 75068,76227 |
| Little Rock | AR | 3 | 3 | 7 | 72202,72201,72205 |
| Little Silver | NJ | 0 | 1 | 1 | 07739 |
| Littlefield | TX | 0 | 14 | 14 | 79339 |
| Live Oak | TX | 0 | 1 | 1 | 78233 |
| Livingston | TX | 0 | 16 | 16 | 77351 |
| Llano | TX | 0 | 15 | 15 | 78643 |
| Lockhart | TX | 0 | 15 | 15 | 78644 |
| Lockwood | MO | 0 | 1 | 1 | 65682 |
| Locust Grove | GA | 0 | 1 | 1 | 30248 |
| London | KY | 1 | 2 | 6 | 40741 |
| Long Grove | IL | 0 | 1 | 1 | 60047 |
| Long Island City | NY | 0 | 1 | 1 | 11101 |
| Longview | TX | 16 | 48 | 84 | 75604,75605,75601,75602 |
| Loop | TX | 0 | 3 | 3 | 79342 |
| Los Fresnos | TX | 0 | 2 | 2 | 78566 |
| Los Gatos | CA | 0 | 1 | 2 | 95032 |
| Los Lunas | NM | 0 | 1 | 1 | 87031 |
| Louisiana | MO | 0 | 1 | 2 | 63353 |
| Louisville | KY | 3 | 3 | 205 | 40202,40245,40208,40207,40258,40206,40205,40229,40223,40299,40241,40243,40218,40222,40213,40214,40219 |
| Loxahatchee | FL | 1 | 0 | 1 | 33470 |
| Lubbock | TX | 6 | 55 | 91 | 79401,79423,79413,79416,79410,79424,79415,79412,79414,79407,79724 |
| LUCAS | TX | 0 | 1 | 1 | 75002 |
| Lucas | TX | 1 | 1 | 2 | 75002 |
| Lufkin | TX | 8 | 28 | 38 | 75904,75901 |
| Lumberton | TX | 0 | 2 | 2 | 77657 |
| Lutherville Timonium | MD | 0 | 1 | 1 | 21093 |
| Lynden | WA | 0 | 1 | 1 | 98264 |
| Lynnwood | WA | 1 | 1 | 2 | 98037 |
| Mabank | TX | 4 | 2 | 7 | 75156,75147 |
| Macomb | IL | 0 | 1 | 3 | 61455 |
| Macon | GA | 0 | 1 | 2 | 31201,31210 |
| Madill | OK | 1 | 0 | 1 | 73446 |
| Madison | IN | 0 | 2 | 4 | 47250 |
| Madison | MS | 0 | 1 | 1 | 39110 |
| Madison | WI | 0 | 1 | 1 | 53703 |
| Madisonville | KY | 0 | 2 | 37 | 42431 |
| Madisonville | TX | 0 | 15 | 15 | 77864 |
| Magnolia | AR | 0 | 1 | 1 | 71753 |
| Magnolia | TX | 3 | 22 | 27 | 77354 |
| Malden | MO | 0 | 1 | 1 | 63863 |
| Manalapan | NJ | 0 | 1 | 1 | 07726 |
| Manasquan | NJ | 0 | 1 | 1 | 08736 |
| Manassas | VA | 0 | 1 | 1 | 20109 |
| Manistee | MI | 0 | 1 | 1 | 49660 |
| Manor | TX | 1 | 6 | 10 | 78653 |
| Mansfield | TX | 144 | 67 | 260 | 76063 |
| Manvel | TX | 0 | 3 | 3 | 77578 |
| Maplewood | NJ | 3 | 0 | 3 | 07040 |
| Marble Falls | TX | 0 | 9 | 9 | 78654 |
| Marfa | TX | 0 | 14 | 14 | 79843 |
| Marietta | GA | 0 | 4 | 111 | 30067,30062,30064,30060,30068,30090,30066,30008 |
| Marionville | MO | 0 | 1 | 1 | 65705 |
| Marlboro | NJ | 0 | 1 | 1 | 07746 |
| Marlin | TX | 0 | 15 | 15 | 76661 |
| Marlton | NJ | 0 | 1 | 1 | 08053 |
| Marseilles | IL | 0 | 1 | 1 | 61341 |
| Marshall | TX | 0 | 19 | 19 | 75670 |
| Marshfield | MO | 0 | 1 | 1 | 65706 |
| Martinez | GA | 0 | 1 | 2 | 30907 |
| Maryland Heights | MO | 0 | 1 | 1 | 63043 |
| Marysville | WA | 0 | 1 | 2 | 98270,98271 |
| Mason | TX | 0 | 14 | 14 | 76856 |
| Matador | TX | 0 | 14 | 14 | 79244 |
| Maumelle | AR | 0 | 1 | 1 | 72113 |
| Mayfield | KY | 0 | 2 | 4 | 42066 |
| Mc Camey | TX | 0 | 3 | 3 | 79752 |
| Mc Kinney | TX | 18 | 6 | 32 | 75071,75069 |
| McAllen | TX | 11 | 42 | 69 | 78504,78501,78503 |
| Mcallen | TX | 0 | 3 | 5 | 78503,78504 |
| McGregor | TX | 0 | 1 | 1 | 76657 |
| McHenry | IL | 0 | 1 | 1 | 60050 |
| MCKINNEY | TX | 0 | 31 | 31 | 75069,75070,75071 |
| McKinney | TX | 629 | 223 | 988 | 75071,75069,75070,75072 |
| Mckinney | TX | 1 | 3 | 6 | 75069,75070,75071 |
| Media | PA | 0 | 1 | 1 | 19063 |
| Melbourne | FL | 0 | 1 | 2 | 32901,32940 |
| MELISSA | TX | 0 | 4 | 4 | 75454 |
| Melissa | TX | 27 | 14 | 41 | 75454 |
| Melrose Park | IL | 0 | 1 | 1 | 60160 |
| Memphis | MO | 0 | 1 | 1 | 63555 |
| Memphis | TN | 4 | 5 | 18 | 38119,38115,38120,38105,38103,38104,38125 |
| Memphis | TX | 0 | 14 | 14 | 79245 |
| Mena | AR | 0 | 1 | 1 | 71953 |
| Menard | TX | 0 | 14 | 14 | 76859 |
| Mentone | TX | 0 | 13 | 13 | 79754 |
| Meridian | ID | 1 | 1 | 2 | 83642 |
| Meridian | TX | 0 | 15 | 15 | 76665 |
| Mertzon | TX | 0 | 14 | 14 | 76941 |
| Mesa | AZ | 0 | 4 | 10 | 85206,85201,85210,85215 |
| MESQUITE | TX | 0 | 27 | 27 | 75150,75149,75181,75126 |
| Mesquite | TX | 258 | 122 | 413 | 75149,75150,75181,75180 |
| Metropolis | IL | 0 | 2 | 4 | 62960 |
| Metuchen | NJ | 0 | 1 | 1 | 08840 |
| Mexia | TX | 0 | 5 | 5 | 76667 |
| Mexico | MO | 0 | 1 | 1 | 65265 |
| Miami | FL | 1 | 3 | 9 | 33156,33143,33176,33183,33128,33137 |
| Miami | TX | 0 | 14 | 14 | 79059 |
| Miami Beach | FL | 0 | 1 | 1 | 33139 |
| Middleton | MA | 0 | 1 | 1 | 01949 |
| Midland | TX | 7 | 38 | 53 | 79701,79705,79707,79706,79703 |
| Midlothian | IL | 0 | 1 | 1 | 60445 |
| Midlothian | TX | 32 | 19 | 58 | 76065 |
| Midwest City | OK | 0 | 1 | 1 | 73110 |
| Mill Creek | WA | 0 | 1 | 2 | 98012 |
| Millen | GA | 0 | 1 | 1 | 30442 |
| Mineola | TX | 0 | 3 | 4 | 75773 |
| Mineral Wells | TX | 17 | 22 | 40 | 76067 |
| Minooka | IL | 1 | 0 | 2 | 60447 |
| Mishawaka | IN | 0 | 1 | 1 | 46545 |
| Mission | KS | 0 | 2 | 2 | 66202 |
| Mission | TX | 4 | 5 | 14 | 78572,78573 |
| Missouri City | TX | 3 | 17 | 25 | 77459,77489 |
| Moab | UT | 0 | 1 | 1 | 84532 |
| Mobile | AL | 1 | 0 | 2 | 36607,36604 |
| Monahans | TX | 0 | 13 | 13 | 79756 |
| Monett | MO | 0 | 1 | 1 | 65708 |
| Monroe | LA | 0 | 3 | 3 | 71203 |
| Monroe | NY | 0 | 1 | 1 | 10950 |
| Monroe City | MO | 0 | 1 | 1 | 63456 |
| Mont Belvieu | TX | 0 | 3 | 3 | 77523 |
| Montague | TX | 0 | 13 | 13 | 76251 |
| Monterey | CA | 0 | 1 | 1 | 93940 |
| Montesano | WA | 0 | 1 | 1 | 98563 |
| Montgomery | AL | 2 | 1 | 3 | 36116,36117 |
| Montgomery | TX | 0 | 5 | 5 | 77356 |
| Morrow | GA | 0 | 2 | 2 | 30260 |
| Morton | TX | 0 | 14 | 14 | 79346 |
| Mount Holly | NJ | 0 | 1 | 1 | 08060 |
| Mount Laurel | NJ | 0 | 1 | 1 | 08054 |
| Mount Pleasant | SC | 0 | 2 | 3 | 29464,29466 |
| Mount Pleasant | TX | 2 | 24 | 28 | 75455 |
| Mount Sterling | IL | 0 | 1 | 2 | 62353 |
| Mount Vernon | MO | 0 | 1 | 1 | 65712 |
| Mount Vernon | TX | 0 | 14 | 14 | 75457 |
| Mount Vernon | WA | 0 | 1 | 2 | 98273 |
| Mount Washington | KY | 0 | 2 | 2 | 40047 |
| Mountain Brk | AL | 0 | 1 | 1 | 35223 |
| Mountain Lakes | NJ | 3 | 0 | 3 | 07046 |
| Mountain View | CA | 0 | 1 | 1 | 94040 |
| Mountain View | MO | 0 | 1 | 1 | 65548 |
| Mountlake Ter | WA | 0 | 1 | 2 | 98043 |
| Mountlake Terrace | WA | 2 | 1 | 4 | 98043 |
| Muleshoe | TX | 0 | 14 | 14 | 79347 |
| Munster | IN | 0 | 1 | 1 | 46321 |
| Murfreesboro | TN | 0 | 2 | 2 | 37130,37129 |
| MURPHY | TX | 1 | 7 | 8 | 75094 |
| Murphy | TX | 47 | 11 | 59 | 75094 |
| Murray | KY | 0 | 2 | 4 | 42071 |
| Muskogee | OK | 2 | 1 | 3 | 74401 |
| N Kansas City | MO | 0 | 1 | 1 | 64116 |
| N RICHLAND HILLS | TX | 0 | 10 | 10 | 76182,76180,76148 |
| Nacogdoches | TX | 2 | 30 | 35 | 75961,75965,75964 |
| Naperville | IL | 1 | 1 | 3 | 60563,60565,60540 |
| Nashville | TN | 0 | 4 | 5 | 37203,37206,37211 |
| Naval Air Station Jr | TX | 0 | 1 | 1 | 76127 |
| Nederland | TX | 1 | 2 | 3 | 77627 |
| Needville | TX | 0 | 1 | 1 | 77461 |
| New Albany | IN | 0 | 2 | 38 | 47150 |
| New Boston | TX | 0 | 13 | 13 | 75570 |
| New Braunfels | TX | 5 | 44 | 61 | 78130,78132 |
| New Braunfles | TX | 0 | 1 | 1 | 78130 |
| New Brunswick | NJ | 0 | 1 | 3 | 08901 |
| New Caney | TX | 1 | 6 | 7 | 77357 |
| New Hyde Park | NY | 0 | 1 | 1 | 11040 |
| New Milford | NJ | 0 | 1 | 1 | 07646 |
| New Orleans | LA | 3 | 3 | 6 | 70131,70112,70119,70130 |
| New Port Richey | FL | 0 | 1 | 1 | 34653 |
| New York | NY | 1 | 3 | 13 | 10027,10019,10001,10013,10011,10031,10128,10004,10016,10005 |
| Newark | DE | 0 | 1 | 1 | 19713 |
| Newark | NJ | 0 | 1 | 1 | 07105 |
| Newburgh | IN | 0 | 2 | 3 | 47630 |
| Newburgh | NY | 0 | 1 | 1 | 12550 |
| Newport | KY | 0 | 1 | 1 | 41071 |
| Newton | AL | 0 | 1 | 1 | 36352 |
| Newton | TX | 0 | 13 | 13 | 75966 |
| Newtown Square | PA | 2 | 1 | 3 | 19073 |
| Nicholasville | KY | 0 | 2 | 18 | 40356 |
| Niles | IL | 0 | 1 | 2 | 60714 |
| Niles | MI | 0 | 1 | 1 | 49120 |
| Nixa | MO | 0 | 1 | 6 | 65714 |
| Norfolk | VA | 0 | 1 | 1 | 23510 |
| Norman | OK | 1 | 1 | 2 | 73069,73072 |
| Norristown | PA | 0 | 1 | 3 | 19403 |
| North Andover | MA | 0 | 1 | 1 | 01845 |
| North Charleston | SC | 0 | 1 | 1 | 29406 |
| North Kansas City | MO | 0 | 1 | 1 | 64116 |
| North Little Rock | AR | 0 | 1 | 1 | 72116 |
| North Port | FL | 0 | 1 | 1 | 34287 |
| NORTH RICHLAND HILLS | TX | 0 | 1 | 1 | 76180 |
| North Richland Hills | TX | 160 | 80 | 255 | 76180,76182 |
| Northbrook | IL | 0 | 1 | 2 | 60062 |
| NORTHLAKE | TX | 0 | 1 | 1 | 76247 |
| Northlake | TX | 3 | 1 | 4 | 76226 |
| Novato | CA | 0 | 1 | 1 | 94945 |
| Novi | MI | 0 | 1 | 1 | 48375 |
| OAK POINT | TX | 0 | 1 | 1 | 75068 |
| Oakdale | PA | 0 | 1 | 1 | 15071 |
| Oakland | CA | 0 | 1 | 1 | 94607 |
| Odem | TX | 0 | 1 | 1 | 78370 |
| Odessa | TX | 3 | 35 | 47 | 79761,79762,79760,79763 |
| Oklahoma City | OK | 2 | 6 | 15 | 73102,73103,73122,73139,73114,73112,73109,73120,73128,73132,73142 |
| Oldsmar | FL | 0 | 1 | 1 | 34677 |
| Olympia | WA | 0 | 2 | 8 | 98502,98506,98512,98501 |
| Omaha | NE | 1 | 2 | 3 | 68164,68102,68127 |
| Omak | WA | 0 | 1 | 1 | 98841 |
| Orange | TX | 1 | 2 | 3 | 77630 |
| Orland Park | IL | 1 | 1 | 2 | 60462 |
| Orlando | FL | 4 | 3 | 8 | 32819,32822,32801,32837 |
| Oro Valley | AZ | 0 | 1 | 1 | 85755 |
| Ossining | NY | 0 | 1 | 1 | 10562 |
| Overland Park | KS | 0 | 2 | 3 | 66213,66215,66209 |
| Owasso | OK | 0 | 2 | 2 | 74055 |
| Oxford | AL | 1 | 0 | 1 | 36203 |
| Oxford | MS | 1 | 0 | 1 | 38655 |
| Ozark | MO | 0 | 1 | 3 | 65721 |
| Ozona | TX | 0 | 14 | 14 | 76943 |
| Paducah | KY | 0 | 2 | 81 | 42001,42003 |
| Paducah | TX | 0 | 14 | 14 | 79248 |
| Painesville | OH | 0 | 1 | 1 | 44077 |
| Paint Rock | TX | 0 | 14 | 14 | 76866 |
| Paintsville | KY | 0 | 1 | 1 | 41240 |
| Palatine | IL | 0 | 1 | 1 | 60067 |
| Palestine | TX | 2 | 26 | 29 | 75803,75801 |
| Palm Beach Gardens | FL | 0 | 1 | 1 | 33410 |
| Palmyra | MO | 0 | 1 | 4 | 63461 |
| Palos Heights | IL | 0 | 1 | 2 | 60463 |
| Pampa | TX | 0 | 17 | 17 | 79065 |
| Panama City | FL | 0 | 1 | 1 | 32405 |
| Panhandle | TX | 0 | 14 | 14 | 79068 |
| PANTEGO | TX | 0 | 2 | 2 | 76013 |
| Paragould | AR | 1 | 0 | 2 | 72450 |
| Paramus | NJ | 3 | 1 | 4 | 07652 |
| Paris | KY | 0 | 2 | 2 | 40361 |
| Paris | MO | 0 | 1 | 1 | 65275 |
| Paris | TN | 0 | 1 | 1 | 38242 |
| Paris | TX | 13 | 34 | 51 | 75460,75462 |
| Pasadena | TX | 4 | 26 | 38 | 77504,77502,77505,77506 |
| Paterson | NJ | 0 | 1 | 1 | 07505 |
| Payson | IL | 0 | 1 | 1 | 62360 |
| Peachtree City | GA | 0 | 1 | 1 | 30269 |
| Pearland | TX | 8 | 61 | 84 | 77584,77581 |
| Pearsall | TX | 0 | 17 | 17 | 78061 |
| Pecos | TX | 0 | 15 | 15 | 79772 |
| Peekskill | NY | 0 | 1 | 1 | 10566 |
| Pensacola | FL | 1 | 3 | 4 | 32502,32534 |
| Peoria | AZ | 1 | 3 | 4 | 85381,85383 |
| Pequannock | NJ | 0 | 1 | 1 | 07440 |
| Perry | GA | 0 | 1 | 1 | 31069 |
| Perrysburg | OH | 1 | 1 | 2 | 43551 |
| Perryton | TX | 0 | 14 | 14 | 79070 |
| Pflugerville | TX | 8 | 16 | 32 | 78660 |
| Pharr | TX | 1 | 2 | 3 | 78577 |
| Philadelphia | PA | 0 | 1 | 3 | 19103,19102,19107 |
| Phillipsburg | NJ | 1 | 0 | 1 | 08865 |
| Phoenix | AZ | 2 | 9 | 25 | 85015,85014,85044,85040,85032,85004,85012,85018,85006,85053,85041,85033,85008,85027,85023,85029 |
| Pikeville | KY | 0 | 2 | 3 | 41501 |
| PILOT POINT | TX | 0 | 5 | 5 | 76258 |
| Pilot Point | TX | 4 | 2 | 6 | 76258 |
| Pine Mountain | GA | 0 | 1 | 1 | 31822 |
| Piscataway | NJ | 1 | 0 | 1 | 08854 |
| Pittsburg | TX | 0 | 16 | 16 | 75686 |
| Pittsburgh | PA | 1 | 2 | 4 | 15238,15232,15222,15236 |
| Pittsfield | IL | 0 | 1 | 1 | 62363 |
| Plains | TX | 0 | 14 | 14 | 79355 |
| Plainsboro | NJ | 0 | 1 | 1 | 08536 |
| Plainview | TX | 1 | 20 | 21 | 79072 |
| PLANO | TX | 0 | 79 | 79 | 75074,75023,75093,75024,75075,75025 |
| Plano | TX | 1361 | 458 | 2133 | 75093,75074,75075,75025,75023,75094,75024 |
| Platte City | MO | 0 | 3 | 3 | 64079 |
| Plattsburgh | NY | 0 | 1 | 1 | 12901 |
| Pleasanton | TX | 0 | 5 | 5 | 78064 |
| Plymouth | MI | 0 | 1 | 1 | 48170 |
| Plymouth | NH | 0 | 1 | 2 | 03264 |
| Point Comfort | TX | 0 | 4 | 4 | 77978 |
| Pompano Beach | FL | 1 | 0 | 1 | 33069 |
| PONDER | TX | 0 | 1 | 1 | 76259 |
| Ponder | TX | 2 | 1 | 3 | 76259 |
| Port Arthur | TX | 0 | 11 | 13 | 77642,77640 |
| Port Chester | NY | 0 | 1 | 1 | 10573 |
| Port Isabel | TX | 0 | 3 | 3 | 78578 |
| Port Lavaca | TX | 0 | 14 | 14 | 77979 |
| Port Orchard | WA | 0 | 1 | 1 | 98366 |
| Port Saint Lucie | FL | 0 | 1 | 1 | 34986 |
| Port Townsend | WA | 0 | 1 | 1 | 98368 |
| Port Washington | NY | 0 | 1 | 1 | 11050 |
| Portage | MI | 0 | 1 | 2 | 49002 |
| Porter | TX | 0 | 2 | 2 | 77365 |
| Portland | TX | 2 | 4 | 6 | 78374 |
| Portsmouth | NH | 0 | 1 | 1 | 03801 |
| Post | TX | 0 | 14 | 14 | 79356 |
| Poteet | TX | 0 | 1 | 1 | 78065 |
| Pottsboro | TX | 9 | 0 | 9 | 75076 |
| Poughkeepsie | NY | 0 | 1 | 2 | 12601 |
| Poulsbo | WA | 0 | 1 | 1 | 98370 |
| Powder Springs | GA | 0 | 1 | 3 | 30127 |
| Powderly | KY | 0 | 2 | 6 | 42367 |
| Powell | OH | 1 | 0 | 1 | 43065 |
| Prague | OK | 0 | 1 | 1 | 74864 |
| Prescott Valley | AZ | 0 | 1 | 1 | 86314 |
| Princeton | KY | 0 | 2 | 8 | 42445 |
| PRINCETON | TX | 0 | 3 | 3 | 75407 |
| Princeton | TX | 27 | 13 | 40 | 75407 |
| Prospect | KY | 0 | 2 | 2 | 40059 |
| PROSPER | TX | 0 | 11 | 11 | 75078 |
| Prosper | TX | 182 | 53 | 255 | 75078 |
| Pullman | WA | 0 | 1 | 3 | 99163 |
| Puyallup | WA | 0 | 1 | 3 | 98373 |
| Quanah | TX | 0 | 15 | 15 | 79252 |
| Queen Creek | AZ | 0 | 1 | 1 | 85142 |
| Quincy | IL | 0 | 1 | 29 | 62301,62305 |
| Quincy | WA | 0 | 1 | 1 | 98848 |
| QUINLAN | TX | 0 | 3 | 3 | 75474 |
| Quinlan | TX | 7 | 6 | 13 | 75474 |
| Quitman | TX | 1 | 14 | 15 | 75783 |
| Rabun Gap | GA | 0 | 1 | 1 | 30568 |
| Radcliff | KY | 0 | 2 | 9 | 40160 |
| Raleigh | NC | 2 | 2 | 4 | 27609,27601 |
| Rankin | TX | 0 | 13 | 13 | 79778 |
| Raymondville | TX | 0 | 14 | 14 | 78580 |
| Reading | PA | 0 | 1 | 1 | 19610 |
| Red Bank | NJ | 0 | 1 | 1 | 07701 |
| Red Oak | TX | 11 | 7 | 18 | 75154 |
| Redmond | WA | 0 | 1 | 4 | 98052 |
| Refugio | TX | 0 | 14 | 14 | 78377 |
| Reno | NV | 1 | 1 | 4 | 89521,89511,89503,89509 |
| Renton | WA | 1 | 1 | 6 | 98057,98056,98058 |
| Rexburg | ID | 0 | 1 | 1 | 83440 |
| RICHARDSON | TX | 0 | 28 | 28 | 75080,75081,75082 |
| Richardson | TX | 444 | 213 | 724 | 75082,75080,75081 |
| Richland | WA | 0 | 1 | 2 | 99352 |
| RICHLAND HILLS | TX | 0 | 4 | 4 | 76180 |
| Richland Hills | TX | 1 | 1 | 2 | 76118 |
| Richmond | KY | 0 | 2 | 46 | 40475 |
| Richmond | TX | 10 | 49 | 69 | 77406,77469,77407 |
| Richmond | VA | 0 | 1 | 1 | 23235 |
| Ridgeland | MS | 0 | 1 | 1 | 39157 |
| Ridgewood | NY | 0 | 1 | 2 | 11385 |
| Rio Grande City | TX | 0 | 14 | 14 | 78582 |
| ROANOKE | TX | 0 | 5 | 5 | 76262 |
| Roanoke | TX | 63 | 19 | 85 | 76262 |
| Robert Lee | TX | 0 | 14 | 14 | 76945 |
| Robstown | TX | 0 | 1 | 1 | 78380 |
| Roby | TX | 0 | 14 | 14 | 79543 |
| Rochester | MI | 0 | 1 | 1 | 48309 |
| Rock Hill | SC | 0 | 1 | 1 | 29730 |
| Rockport | TX | 0 | 19 | 19 | 78382 |
| Rocksprings | TX | 0 | 15 | 15 | 78880 |
| Rockville Centre | NY | 0 | 1 | 1 | 11570 |
| ROCKWALL | TX | 0 | 13 | 13 | 75087,75032 |
| Rockwall | TX | 325 | 142 | 515 | 75032,75087 |
| Rocky Mount | NC | 0 | 1 | 1 | 27804 |
| Rogers | AR | 0 | 2 | 3 | 72758,72756 |
| Rogersville | MO | 0 | 1 | 1 | 65742 |
| Rolla | MO | 0 | 1 | 8 | 65401 |
| Rome | GA | 0 | 1 | 1 | 30161 |
| Rosenberg | TX | 1 | 4 | 5 | 77471 |
| Roseville | CA | 0 | 1 | 1 | 95661 |
| Roswell | GA | 0 | 1 | 31 | 30075,30076 |
| Roswell | NM | 0 | 1 | 1 | 88201 |
| Round Rock | TX | 13 | 42 | 81 | 78681,78664,78665 |
| ROWLETT | TX | 0 | 8 | 8 | 75088 |
| Rowlett | TX | 121 | 50 | 178 | 75089,75088 |
| Roy | WA | 0 | 1 | 1 | 98580 |
| Royal Oak | MI | 1 | 1 | 3 | 48067,48073 |
| Royal Palm Beach | FL | 0 | 1 | 1 | 33411 |
| ROYSE CITY | TX | 0 | 4 | 4 | 75189 |
| Royse City | TX | 29 | 10 | 51 | 75189 |
| Ruidoso | NM | 0 | 1 | 1 | 88345 |
| Rule | TX | 0 | 14 | 14 | 79547 |
| Rushville | IL | 0 | 1 | 2 | 62681 |
| Rusk | TX | 0 | 13 | 13 | 75785 |
| SACHSE | TX | 0 | 5 | 5 | 75048 |
| Sachse | TX | 26 | 17 | 44 | 75048 |
| Saginaw | TX | 5 | 6 | 11 | 76179,76131 |
| Saint Charles | IL | 0 | 2 | 2 | 60174 |
| Saint Charles | MO | 0 | 2 | 3 | 63303,63301 |
| Saint Joseph | MI | 0 | 1 | 1 | 49085 |
| Saint Joseph | MO | 0 | 1 | 3 | 64506,64501,64507 |
| Saint Louis | MO | 2 | 5 | 14 | 63147,63139,63103,63108,63143,63119,63117,63132,63131,63128 |
| Saint Paul | MN | 0 | 1 | 1 | 55117 |
| Saint Peters | MO | 0 | 1 | 1 | 63376 |
| Saint Robert | MO | 0 | 1 | 2 | 65584 |
| Salado | TX | 0 | 1 | 1 | 76571 |
| Salem | OR | 0 | 1 | 1 | 97301 |
| Salinas | CA | 0 | 1 | 2 | 93906,93901 |
| San Angelo | TX | 6 | 30 | 40 | 76904,76901,76903 |
| San Antonio | TX | 35 | 138 | 581 | 78216,78207,78228,78217,78254,78229,78258,78251,78235,78233,78212,78248,78201,78224,78238,78215,78249,78223,78230,78209,78205,78253,78260,78240,78259,78232,78239,78245,78257,78250,78218,78221,78236,78237,78242,78211,78213,78220,78214,78244,78247,78222,78227,78231,78256,78288,78219,78263 |
| San Augustine | TX | 0 | 13 | 13 | 75972 |
| San Benito | TX | 0 | 3 | 3 | 78586 |
| San Diego | TX | 0 | 14 | 14 | 78384 |
| San Francisco | CA | 0 | 2 | 3 | 94108,94115,94105 |
| San Jose | CA | 0 | 1 | 6 | 95128,95148,95121,95112,95116,95124 |
| San Juan | TX | 2 | 1 | 3 | 78589 |
| San Marcos | TX | 6 | 39 | 50 | 78666 |
| San Saba | TX | 0 | 15 | 15 | 76877 |
| Sand Springs | OK | 0 | 1 | 1 | 74063 |
| Sanderson | TX | 0 | 14 | 14 | 79848 |
| Sandersville | GA | 0 | 1 | 3 | 31082 |
| Sandusky | OH | 1 | 0 | 1 | 44870 |
| Sandy Springs | GA | 0 | 1 | 1 | 30350 |
| Sanford | FL | 1 | 0 | 1 | 32771 |
| SANGER | TX | 0 | 2 | 2 | 76266 |
| Sanger | TX | 6 | 4 | 10 | 76266 |
| Santa Ana | CA | 0 | 1 | 2 | 92704 |
| Santa Fe | NM | 0 | 1 | 1 | 87505 |
| Sarasota | FL | 0 | 4 | 4 | 34239,34237,34232 |
| Sarita | TX | 0 | 13 | 13 | 78385 |
| Savannah | GA | 0 | 1 | 4 | 31405,31404 |
| Savannah | TN | 0 | 1 | 1 | 38372 |
| Schaumburg | IL | 0 | 1 | 2 | 60173 |
| Schertz | TX | 0 | 9 | 12 | 78154 |
| Scottsburg | IN | 0 | 2 | 2 | 47170 |
| Scottsdale | AZ | 2 | 3 | 5 | 85258,85254,85260,85250 |
| Seabrook | TX | 0 | 1 | 1 | 77586 |
| SEAGOVILLE | TX | 0 | 3 | 3 | 75159 |
| Seagoville | TX | 5 | 8 | 13 | 75159 |
| Sealy | TX | 0 | 3 | 3 | 77474 |
| Seattle | WA | 4 | 5 | 51 | 98107,98105,98119,98112,98104,98133,98115,98199,98134,98101,98103,98109,98166,98116,98188,98198,98102,98155,98122,98118,98126,98108,98144 |
| Sebring | FL | 0 | 1 | 1 | 33870 |
| Secaucus | NJ | 3 | 0 | 3 | 07094 |
| Sedona | AZ | 1 | 0 | 1 | 86336 |
| Seguin | TX | 9 | 22 | 31 | 78155 |
| Sellersburg | IN | 0 | 2 | 4 | 47172 |
| Selma | TX | 0 | 21 | 21 | 78154 |
| Seminole | FL | 0 | 1 | 1 | 33772 |
| Seminole | TX | 0 | 13 | 13 | 79360 |
| Seneca | SC | 1 | 1 | 2 | 29678 |
| Senoia | GA | 0 | 1 | 1 | 30276 |
| Sequim | WA | 0 | 1 | 2 | 98382 |
| Sewell | NJ | 0 | 1 | 1 | 08080 |
| Seymour | MO | 0 | 1 | 1 | 65746 |
| Seymour | TX | 0 | 16 | 16 | 76380 |
| Shavano Park | TX | 0 | 1 | 1 | 78231 |
| Shelbyville | KY | 1 | 2 | 7 | 40065 |
| Shenandoah | TX | 2 | 5 | 8 | 77384,77385 |
| Shepherdsville | KY | 1 | 2 | 5 | 40165 |
| SHERMAN | TX | 0 | 16 | 16 | 75090,75092 |
| Sherman | TX | 226 | 145 | 403 | 75090,75092 |
| Shiner | TX | 0 | 1 | 1 | 77984 |
| Shreveport | LA | 0 | 1 | 1 | 71105 |
| Sierra Blanca | TX | 0 | 13 | 13 | 79851 |
| Siloam Springs | AR | 0 | 1 | 1 | 72761 |
| Silsbee | TX | 2 | 3 | 5 | 77656 |
| Silver City | NM | 0 | 1 | 1 | 88061 |
| Silverdale | WA | 0 | 1 | 4 | 98383 |
| Silverton | TX | 0 | 14 | 14 | 79257 |
| Sioux City | IA | 1 | 1 | 2 | 51106 |
| Skokie | IL | 0 | 1 | 1 | 60077 |
| Slidell | TX | 0 | 1 | 1 | 76267 |
| Smyrna | GA | 0 | 3 | 25 | 30080,30082 |
| Snohomish | WA | 0 | 1 | 2 | 98296,98290 |
| Snoqualmie | WA | 0 | 1 | 1 | 98065 |
| Snyder | TX | 0 | 16 | 16 | 79549 |
| Somerset | KY | 0 | 2 | 8 | 42503,42501 |
| Somerset | NJ | 0 | 2 | 2 | 08873 |
| Sonora | KY | 0 | 2 | 2 | 42776 |
| Sonora | TX | 0 | 14 | 14 | 76950 |
| South Bend | IN | 0 | 1 | 1 | 46637 |
| South Houston | TX | 0 | 1 | 1 | 77587 |
| SOUTHLAKE | TX | 0 | 6 | 6 | 76092 |
| Southlake | TX | 247 | 83 | 345 | 76092 |
| Spanaway | WA | 0 | 1 | 1 | 98387 |
| Sparta | NJ | 0 | 2 | 3 | 07871 |
| Spartanburg | SC | 1 | 1 | 2 | 29303,29301 |
| Spearman | TX | 0 | 14 | 14 | 79081 |
| Spicewood | TX | 0 | 1 | 1 | 78669 |
| Spokane | WA | 0 | 2 | 19 | 99203,99204,99207,99201,99206,99218,99202,99224,99223 |
| Spokane Valley | WA | 0 | 2 | 2 | 99206,99216 |
| Spring | TX | 21 | 48 | 124 | 77388,77373,77389,77386,77380,77381,77379,77382 |
| Spring Branch | TX | 0 | 7 | 8 | 78070 |
| Spring Valley | NY | 0 | 1 | 1 | 10977 |
| Springdale | AR | 0 | 2 | 4 | 72764 |
| Springfield | IL | 0 | 1 | 2 | 62704,62711 |
| Springfield | MO | 1 | 3 | 6 | 65807,65804,65806,65802 |
| Springfield | NJ | 0 | 1 | 1 | 07081 |
| Springfield | OH | 0 | 1 | 1 | 45503 |
| Springfield | PA | 1 | 0 | 1 | 19064 |
| St Augustine | FL | 1 | 0 | 1 | 32092 |
| Stafford | TX | 1 | 27 | 28 | 77477 |
| Stanton | TX | 0 | 13 | 13 | 79782 |
| Staten Island | NY | 0 | 1 | 4 | 10306,10301,10312,10314 |
| Stephenville | TX | 3 | 29 | 37 | 76401 |
| Sterling City | TX | 0 | 14 | 14 | 76951 |
| Sterling Heights | MI | 0 | 1 | 1 | 48314 |
| Stillwater | OK | 0 | 1 | 1 | 74075 |
| Stinnett | TX | 0 | 14 | 14 | 79083 |
| Stockbridge | GA | 0 | 1 | 2 | 30281 |
| Stratford | TX | 0 | 14 | 14 | 79084 |
| Stuart | FL | 0 | 1 | 2 | 34996,34997 |
| Suffern | NY | 0 | 1 | 1 | 10901 |
| Sugar Land | TX | 18 | 62 | 109 | 77479,77478,77498 |
| Sulphur Springs | TX | 6 | 28 | 36 | 75482 |
| Sumner | WA | 0 | 1 | 1 | 98390 |
| Sun City Center | FL | 0 | 1 | 1 | 33573 |
| Sun City West | AZ | 1 | 0 | 1 | 85375 |
| Sunnyvale | CA | 0 | 1 | 1 | 94087 |
| SUNNYVALE | TX | 0 | 2 | 2 | 75182 |
| Sunnyvale | TX | 41 | 25 | 68 | 75182 |
| Sunset Valley | TX | 0 | 1 | 1 | 78745 |
| Surprise | AZ | 1 | 4 | 5 | 85374,85378,85388 |
| Sweetwater | TX | 0 | 15 | 15 | 79556 |
| Tacoma | WA | 3 | 1 | 18 | 98402,98466,98406,98444,98409,98405 |
| Tahoka | TX | 0 | 14 | 14 | 79373 |
| Tallahassee | FL | 1 | 0 | 1 | 32308 |
| Tampa | FL | 7 | 4 | 12 | 33614,33613,33609,33624,33618 |
| Tavares | FL | 0 | 1 | 1 | 32778 |
| Taylor | TX | 0 | 2 | 2 | 76574 |
| Taylorsville | KY | 0 | 2 | 2 | 40071 |
| Tempe | AZ | 1 | 3 | 4 | 85283,85282,85284 |
| Temple | TX | 2 | 34 | 40 | 76502,76501,76504 |
| TERRELL | TX | 0 | 5 | 5 | 75160 |
| Terrell | TX | 44 | 29 | 73 | 75160 |
| Texarkana | TX | 4 | 14 | 19 | 75503,75501 |
| Texas City | TX | 0 | 11 | 12 | 77591,77590 |
| THE COLONY | TX | 0 | 6 | 6 | 75056 |
| The Colony | TX | 44 | 25 | 75 | 75056 |
| The Woodlands | TX | 2 | 2 | 4 | 77384,77380 |
| Thomaston | GA | 0 | 1 | 1 | 30286 |
| Thomson | GA | 0 | 1 | 2 | 30824 |
| Throckmorton | TX | 0 | 14 | 14 | 76483 |
| Tiger | GA | 0 | 1 | 1 | 30576 |
| Tilden | TX | 0 | 14 | 14 | 78072 |
| Timpson | TX | 1 | 0 | 1 | 75975 |
| Tinley Park | IL | 1 | 0 | 1 | 60477 |
| Toledo | OH | 0 | 1 | 1 | 43606 |
| Tolleson | AZ | 0 | 1 | 1 | 85353 |
| Tomball | TX | 6 | 44 | 58 | 77375,77377 |
| Toms River | NJ | 0 | 1 | 1 | 08753 |
| Topeka | KS | 0 | 1 | 1 | 66603 |
| Torrance | CA | 0 | 1 | 1 | 90503 |
| Towson | MD | 0 | 1 | 1 | 21204 |
| Trenton | MI | 0 | 1 | 1 | 48183 |
| Trenton | NJ | 0 | 1 | 1 | 08648 |
| TROPHY CLUB | TX | 0 | 1 | 1 | 76262 |
| Trophy Club | TX | 1 | 1 | 2 | 76262 |
| Troy | MI | 0 | 1 | 1 | 48084 |
| Truckee | CA | 0 | 1 | 1 | 96161 |
| Truth Or Consequences | NM | 0 | 1 | 1 | 87901 |
| Tucson | AZ | 0 | 3 | 27 | 85705,85741,85718,85747,85712,85755,85743,85745,85714,85710,85716 |
| Tukwila | WA | 0 | 1 | 1 | 98188 |
| Tulia | TX | 0 | 14 | 14 | 79088 |
| Tulsa | OK | 8 | 3 | 18 | 74145,74104,74133,74136,74135,74115 |
| Tumwater | WA | 0 | 1 | 1 | 98501 |
| Tupelo | MS | 1 | 1 | 2 | 38801,38804 |
| Tuscaloosa | AL | 0 | 1 | 1 | 35401 |
| Twinsburg | OH | 0 | 1 | 1 | 44087 |
| Twisp | WA | 0 | 1 | 1 | 98856 |
| Tyler | TX | 31 | 58 | 122 | 75703,75702,75701,75704,75707,75708 |
| Union City | TN | 0 | 2 | 2 | 38261 |
| Uniondale | NY | 0 | 1 | 1 | 11553 |
| Uniontown | PA | 1 | 0 | 1 | 15401 |
| Universal City | TX | 0 | 6 | 7 | 78148 |
| University Place | WA | 1 | 0 | 1 | 98466 |
| Urbandale | IA | 1 | 2 | 3 | 50322,50323 |
| Ursa | IL | 0 | 1 | 1 | 62376 |
| Uvalde | TX | 0 | 17 | 17 | 78801 |
| Valdosta | GA | 1 | 2 | 3 | 31601 |
| VAN ALSTYNE | TX | 0 | 1 | 1 | 75495 |
| Van Alstyne | TX | 5 | 6 | 11 | 75495 |
| Van Horn | TX | 0 | 14 | 14 | 79855 |
| Vancouver | WA | 1 | 4 | 15 | 98662,98660,98661,98665,98685,98684,98686 |
| Vega | TX | 0 | 14 | 14 | 79092 |
| Vernon | TX | 0 | 17 | 17 | 76384 |
| Victoria | TX | 1 | 26 | 31 | 77901,77904 |
| Vidor | TX | 0 | 13 | 13 | 77662 |
| Villa Rica | GA | 0 | 1 | 3 | 30180 |
| Vista | CA | 0 | 1 | 1 | 92081 |
| Waco | TX | 4 | 42 | 55 | 76706,76710,76705,76711,76701,76708,76712 |
| Warm Springs | GA | 0 | 1 | 1 | 31830 |
| Warminster | PA | 0 | 1 | 1 | 18974 |
| Warsaw | IL | 0 | 1 | 1 | 62379 |
| Washington | DC | 0 | 2 | 3 | 20004,20005 |
| WATAUGA | TX | 0 | 3 | 3 | 76148 |
| Watauga | TX | 18 | 9 | 27 | 76148 |
| Wauconda | IL | 0 | 1 | 1 | 60084 |
| Waxahachie | TX | 52 | 53 | 114 | 75165,75167 |
| Waycross | GA | 0 | 1 | 1 | 31501 |
| Wayne | NJ | 0 | 2 | 2 | 07470 |
| Waynesboro | GA | 0 | 1 | 2 | 30830 |
| Weatherford | TX | 33 | 66 | 116 | 76086,76087,76085 |
| Webster | TX | 2 | 27 | 37 | 77598 |
| Wellington | FL | 0 | 1 | 1 | 33414 |
| Wellington | TX | 0 | 14 | 14 | 79095 |
| Wenatchee | WA | 0 | 1 | 2 | 98801 |
| Weslaco | TX | 1 | 6 | 8 | 78596,78599 |
| Wesley Chapel | FL | 0 | 1 | 1 | 33543 |
| West | TX | 0 | 1 | 1 | 76691 |
| West Bloomfield | MI | 0 | 1 | 1 | 48322 |
| West Columbia | SC | 1 | 0 | 1 | 29169 |
| West Des Moines | IA | 0 | 3 | 4 | 50266,50265 |
| West Lake Hills | TX | 0 | 1 | 1 | 78746 |
| West Orange | TX | 0 | 2 | 2 | 77630 |
| West Paducah | KY | 0 | 2 | 2 | 42086 |
| West Palm Beach | FL | 0 | 1 | 1 | 33411 |
| West Point | GA | 0 | 1 | 3 | 31833 |
| Westbury | NY | 0 | 2 | 2 | 11590 |
| Westchester | IL | 0 | 2 | 3 | 60154 |
| Westerville | OH | 0 | 1 | 2 | 43082 |
| Westlake | OH | 0 | 1 | 1 | 44145 |
| WESTLAKE | TX | 0 | 1 | 1 | 76262 |
| Westwood | NJ | 0 | 1 | 1 | 07675 |
| Westworth Village | TX | 0 | 4 | 4 | 76114 |
| Wharton | TX | 0 | 16 | 16 | 77488 |
| Wheeler | TX | 0 | 14 | 14 | 79096 |
| Wheeling | IL | 0 | 1 | 1 | 60090 |
| White Settlement | TX | 3 | 0 | 3 | 76108 |
| Whitesboro | TX | 2 | 1 | 3 | 76273 |
| Whitestone | NY | 0 | 1 | 1 | 11357 |
| WHITEWRIGHT | TX | 0 | 1 | 1 | 75491 |
| Whitney | TX | 0 | 1 | 1 | 76692 |
| Wichita | KS | 0 | 1 | 2 | 67202 |
| Wichita Falls | TX | 10 | 42 | 58 | 76308,76301,76306,76302,76309,76310 |
| Wickliffe | OH | 0 | 1 | 1 | 44092 |
| Williamsburg | KY | 0 | 2 | 8 | 40769 |
| Willis | TX | 1 | 3 | 5 | 77318,77378 |
| Willow Park | TX | 1 | 3 | 4 | 76087 |
| Wills Point | TX | 1 | 1 | 2 | 75169 |
| Wilmette | IL | 0 | 1 | 1 | 60091 |
| Wilmington | DE | 0 | 2 | 2 | 19801,19808 |
| Wimberley | TX | 0 | 1 | 1 | 78676 |
| Windcrest | TX | 1 | 6 | 7 | 78239,78218 |
| Winnsboro | TX | 0 | 2 | 2 | 75494 |
| Winston Salem | NC | 1 | 0 | 1 | 27103 |
| Winter Park | FL | 1 | 0 | 1 | 32789 |
| Wixom | MI | 0 | 3 | 4 | 48393 |
| Woodbridge | NJ | 0 | 1 | 1 | 07095 |
| Woodinville | WA | 0 | 1 | 2 | 98072 |
| Woodside | NY | 0 | 1 | 1 | 11377 |
| Woodstock | GA | 0 | 1 | 14 | 30188,30189 |
| Woodstock | IL | 0 | 1 | 1 | 60098 |
| Woodville | TX | 0 | 13 | 13 | 75979 |
| Woodway | TX | 4 | 17 | 24 | 76712 |
| Wyckoff | NJ | 0 | 1 | 1 | 07481 |
| WYLIE | TX | 0 | 10 | 10 | 75098 |
| Wylie | TX | 73 | 45 | 124 | 75098 |
| Wyoming | MI | 0 | 1 | 1 | 49519 |
| Yakima | WA | 1 | 2 | 6 | 98903,98901,98902 |
| Yelm | WA | 0 | 1 | 2 | 98597 |
| Yoakum | TX | 0 | 1 | 1 | 77995 |
| Yonkers | NY | 0 | 1 | 1 | 10705 |
| York | PA | 0 | 1 | 1 | 17402 |
| Yuma | AZ | 0 | 1 | 1 | 85365 |
| Zapata | TX | 0 | 14 | 14 | 78076 |

_Full machine-readable version: `city-list.csv`._
