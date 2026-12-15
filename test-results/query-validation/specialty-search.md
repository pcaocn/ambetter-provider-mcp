# Test C — Specialty Search Correctness (redo)

All 20 C cases **PASS** (18 specialty cases + 2 exact-city cases). Matching
behavior was established from the actual source specialty strings and then
verified case-by-case.

## How specialty matching works (verified)

- The source carries **free-text specialty strings only** (e.g.
  `"Internal Medicine: Interventional Cardiology"`) — no taxonomy codes.
- Matching is **case-insensitive substring** over each specialty entry
  (`LOWER(specialties_json) LIKE '%term%'` in geo SQL;
  `specialty.toLowerCase().includes(term)` in the legacy path).
- There is **no synonym, abbreviation, or stemming expansion**, and no
  exact-entry mode. Multi-specialty providers match once (provider-row query),
  never duplicated per specialty.
- **City matching is exact** (whole-name, case-insensitive) — see the last
  two rows of the table below.

## Term-by-term results (geo search, Allen 30mi)

| Query term | Geo total | DB-wide substring count | Interpretation |
|---|---:|---:|---|
| `Cardiology` | 130 | 158 | substring over entries containing "cardiology" |
| `cardiology` / `CARDIOLOGY` | 130 / 130 | 158 | case-insensitive ✓ |
| `Cardiologist` | 0 | 0 | source strings say "Cardiology", never "Cardiologist" |
| `Internal Medicine` | 1,652 | 1,982 | matches plain + all `Internal Medicine: …` subspecialties |
| `Internal Medicine Physician` | 0 | 0 | phrase not present in source strings |
| `Family Medicine` | 596 | 754 | matches `Family Medicine` entries only |
| `Family Nurse Practitioner` | 0 | 0 | source form is `Nurse Practitioner: Family` (+ variants) — contiguous phrase absent |
| `Pediatrics` | 678 | 776 | exact-root entries + `Pediatrics: …` subspecialties |
| `Pediatric` | 774 | — | broader substring: also catches `Pediatric Cardiology`, `Pediatric Critical Care`, NP: Pediatrics, etc. |
| `Pediatric Cardiology` | 54 | 55 | |
| `OB/GYN` | 7 | 7 | literal abbreviation entries exist but are rare |
| `Obstetrics & Gynecology` | 318 | 390 | the canonical source form |
| `OBGYN` | 0 | 0 | no such string in source |
| `Gynecology` | 318 | 390 | same set as the full phrase in practice |
| `Cardiology` + target plan 2027 | 57 | 70 (DB-wide + plan) | combined specialty+plan+geo filter ✓ |
| `city=Allen` + Cardiology | 2 | 2 (exact-city recomputed) | only providers with an exact-Allen address |
| `city=All` | 0 | 0 | partial city terms match nothing (exact matching) |
| facility search with `specialty=Cardiology` | 0 | — | facilities carry no specialty text (honest empty) |

Geo totals are lower than DB-wide counts solely due to the ≤30mi centroid
filter (buffer-zone records excluded); every geo total was reproduced
independently from DB rows + GeoNames centroids.

## The cardiology figures, explained

- **158** = distinct providers (DB-wide, before distance filtering) with ≥1
  specialty entry containing the substring `cardiology`. Entry breakdown:
  `Internal Medicine: Interventional Cardiology` 97 +
  `Pediatrics: Pediatric Cardiology` 55 +
  `Internal Medicine: Advanced Heart Failure and Transplant Cardiology` 6 +
  `Nuclear Medicine: Nuclear Cardiology` 2 = 160 memberships over 158
  providers (2 providers carry two cardiology entries).
- **70** = subset of those 158 also listing target HIOS 2027 in source `plans[]`
  (verified against original shard records).
- Within the 30-mile search radius: **130** and **57** respectively (MCP totals,
  independently reproduced). With exact city = Allen: **2**.
- These are **broad text matches over free-text specialty strings**, not exact
  specialty codes — there is no `207RC0000X`-style code anywhere in this
  source, which is why NUCC-code queries return explicit
  `unsupported_taxonomy_code`.

## Verified properties

- Correct specialty association: source `specialty[]` ↔ DB `specialties_json`
  exact for all 33 extracted records, including multi-specialty providers
  (Paula Gillman `1588770804`: 5 specialties preserved, no duplication).
- No false positives beyond documented substring semantics (e.g. `Pediatric`
  ⊃ `Pediatrics` results is expected substring behavior, not a bug).
- No false negatives from normalization: case variants behave identically;
  punctuation in terms is matched literally (escape-aware `LIKE`).
- City terms match whole city names only: `city=Allen` returns only
  Allen-addressed providers; the partial term `All` returns nothing.
- Combined filters compose correctly: specialty + plan + geography
  (`Cardiology` + target2027 → 57, independently reproduced).
- Provider/facility separation intact: facility specialty queries return 0
  rather than leaking provider specialties into facility results.
