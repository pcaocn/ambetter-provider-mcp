# Ambetter MCP — Database Query Validation Report (A/B/C)

Validation-only investigation. No production source code, configuration, or
database contents were modified during the validation itself. (One follow-up
fix — exact city matching — was made *after* validation at the user's
request; see §8.) All artifacts live in `test-results/query-validation/`;
reference shards were downloaded to `reference-shards/`, extracted, and
deleted (0 files remain).

## 1. Environment

| Item | Value |
|---|---|
| Git branch / commit | `main` @ `93e396a52cba73a8e677f8da354b1c77990cb82b` (v1.2.1), working tree clean at start |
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
- **Geo search** (`geo-db.ts queryKind` + `geo-search.ts`): SQL filters
  (name/NPI/specialty/facility-type case-insensitive substring, same-address
  EXISTS for city/state/ZIP, plan EXISTS with exact integer year via
  `json_each` — never substring year matching), then distance filtering:
  exact haversine if the record has coordinates (none in this source),
  otherwise **ZIP-centroid** distance (`basis:"zip_centroid"`, note in every
  result), minimum across the provider's addresses, applied before pagination.
  One result row per provider, carrying **all** its addresses.
- **Legacy nationwide search** (`search-core.ts`): same substring semantics
  in memory/SQL; reachable only via explicit `nationwide_opt_in` or
  `get_provider` fallback.
- **Disclaimers:** every plan-bearing response carries
  `exact_member_variant_verified: false`, `hios_plan_id_match`,
  `requested_member_variant`, `requested_variant_suffix`, and a note that the
  source stores bare HIOS IDs only.

**City matching (pre-fix, as validated):** substring (`LIKE '%allen%'` /
`.includes()`), so `Allen` also matched `McAllen` and `All` matched almost
everything. Fixed after validation — see §8.

## 3. Methodology (independent reference)

1. Selected 33 deterministic records from the DB (read-only,
   `select-records.mjs` → `selected.json`), spanning 30 unique source shards.
2. Downloaded **only those 30 shards** from the production index, extracted
   the original records (`reference-records.json`, 33/33 found), then deleted
   the shard files (`extract-reference.mjs`).
3. Compared source vs DB normalized representations (plans, addresses incl.
   phones, specialties) — `analyze.mjs`. **Result: 33/33 exact on all three.**
4. Ran 71 query cases through a freshly spawned current MCP server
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
`1003127259`, 7 addresses), TX+OOS (Emily Barr `1003780370`: Dallas TX +
Fulton MO; Aileen Padilla `1013394162`: TX/OH/OK), boundary-in (27.1–27.3 mi),
buffer-out (33.8–39.6 mi), multi-address facilities (`1003017096` etc.).
C: specialty-term battery + multi-specialty provider Paula Gillman
`1588770804` (5 specialties).

## 4. Results summary

| Area | Cases | Pass | Fail | Unknown |
|---|---:|---:|---:|---:|
| A — Plan filtering | 35 | 35 | 0 | 0 |
| B — Multiple locations / geography | 18 | 18 | 0 | 0 |
| C — Specialty search | 18 | 18 | 0 | 0 |
| **Total** | **71** | **71** | **0** | **0** |

Source↔DB fidelity: **33/33 exact** on plans, addresses (incl. phones), and
specialties. Per-case detail in `test-matrix.csv` and §5 below; area detail in
`plan-filtering.md`, `multiple-locations.md`, `specialty-search.md`.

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

### C — Specialty search (18/18 PASS)

All queries: geo search `location:"Allen, TX"`, `limit:1`, comparing
`total_count` to an independently computed DB expectation (substring match +
centroid ≤30mi).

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

Cardiology figures reconciled: **158** = DB-wide providers with ≥1 specialty
entry containing the substring "cardiology" (Interventional Cardiology 97 +
Pediatric Cardiology 55 + Advanced Heart Failure/Transplant Cardiology 6 +
Nuclear Cardiology 2 = 160 memberships / 158 providers); **70** of those also
list target HIOS 2027. Within 30 miles: 130 / 57. These are broad text matches
over free-text strings, not taxonomy codes (the source has none).

## 6. Findings (no correctness defects in A/B/C search logic)

1. **City substring matching (severity: medium — FIXED after validation, see §8).**
   Pre-fix, `city:"Allen"` also matched `McAllen` (and `city:"All"` matched
   nearly everything) in geo SQL, legacy index SQL, and the in-memory matcher.
   Observed live before the fix: McAllen cardiologists returned for
   Allen-scoped queries when no city filter was applied is expected (30mi
   radius), but an explicit `city=Allen` filter also matching McAllen is wrong.
2. **Two requested A categories are genuinely empty in this dataset** (verified):
   target HIOS only ever appears as `[2027]` (4,923 rows / 4,922 NPIs), and every
   `87226TX0060009`/2027 provider also lists the target. Negative tests therefore
   used wrong-year and nonexistent-HIOS queries. Informational.
3. **Geo results return all addresses** of a qualifying provider (incl.
   out-of-area/out-of-state) with a single minimum distance — documented
   semantics; callers must not read the address list as in-radius only.
4. **Buffer-zone records** (30–40mi centroid) are retained and
   `get_provider`-findable but excluded from radius-30 searches — by design.
5. **Specialty matching is substring-only** (no synonyms/abbreviations):
   `Cardiologist`, `OBGYN`, `Family Nurse Practitioner`, and
   `Internal Medicine Physician` all return 0 against the actual source strings.
6. **`get_provider` from the geo DB** returns the normalized local copy (raw
   files are deleted after ingestion) with an explicit `source_note`;
   normalized-field fidelity vs source verified 33/33.
7. Minor metadata quirk: `built_at` is stamped at build start rather than
   publication (~16 min on the full build). Informational only.

## 7. Proposed regression tests (mock-fixture style, for a future phase)

HIOS match correct/wrong/no year; multiple plans preserved per record;
multi-address provider with distinct per-address phones; TX+out-of-state
retention and qualification; boundary centroid inclusion at ≤30mi and buffer
exclusion at >30mi; empty candidate ZIP returns 0; specialty substring cases
above (including the 0-result variants); combined specialty+plan+geo totals;
variant-disclaimer fields. (Exact-city tests were added immediately with the
§8 fix: `tests/city-exact.test.ts`.)

## 8. Post-validation fix: exact city matching

At the user's request after this validation, city filtering was changed from
substring to **exact case-insensitive equality** (trimmed) in all three search
paths: geo SQL (`geo-db.ts`), legacy index SQL (`index-db.ts`), and the
in-memory matcher (`search-core.ts recordMatches`). Regression tests
(`tests/city-exact.test.ts`, 3 tests incl. a near-Allen "McAllen" decoy in
both geo and legacy paths) and full-suite pass (123 tests) accompany the fix.
Verified against the real database with the rebuilt server:
`city=Allen` + Cardiology → total 2, both in Allen; `city=All` → 0;
`city=McAllen` → 9 (its own exact matches). Name and specialty matching remain
substring by design.

## 9. Confirmation

Production database file checksum is **identical** before and after validation
(`52a33a16…d52a`), integrity `ok`, counts unchanged (13,445 providers /
4,558 facilities / 41,996 addresses). No source code, configuration, schema,
or data was modified during validation; reference shards were deleted after
extraction (0 files remain in `reference-shards/`). The §8 city fix was a
separate, subsequent code change (no database modification).
