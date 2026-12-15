# Test B — Multiple Locations & Geographic Filtering (redo)

All 18 B cases **PASS**. Ground truth = original `addresses[]` from source shards.
Source↔DB address fidelity: **33/33 records exact** (street, suite, city, state,
ZIP5, and per-address phone), including multi-address records — no address was
reassigned, collapsed, or lost.

## Exact current semantics (documented from code + observed behavior)

1. **Qualification is per-provider, on the minimum address distance.**
   `geoDistance()` takes the minimum over the provider's addresses (exact
   haversine if any address has coordinates — none do in this source —
   otherwise ZIP-centroid distance). A provider qualifies when that minimum
   is ≤ requested radius.
2. **The result returns ALL of the provider's addresses**, not only the
   qualifying ones — including out-of-area and out-of-state addresses
   (see example below). Callers must not read the address list as
   "addresses within radius".
3. **No duplication:** one match object per provider/facility regardless of
   how many addresses match (DB query is per provider row; addresses are
   attached, not joined into multiple result rows).
4. **Buffer-zone records** (centroid >30mi, ≤40mi) are retained in the DB and
   findable via `get_provider`, but excluded from radius-30 geo searches.
5. **Distances are ZIP-centroid approximations** (`basis:"zip_centroid"`,
   explicit note in every result; `best_zip_tier:null`). No result claims
   street-address or driving distance. Addresses whose ZIP is absent from the
   dataset would report `basis:"unknown"` with null distance (none occurred
   in these cases — retained ZIPs all resolve in the GeoNames dataset).
6. **City matching is exact** (case-insensitive whole-name equality on the
   trimmed city): `city=Allen` returns only providers with an Allen address;
   a partial term such as `All` matches nothing. (Fixed after the previous
   validation round; verified live in §C of REPORT.md.)

## Cases

| Group | n | Expected | Actual | Result |
|---|---:|---|---|---|
| Multi-TX locations (≥3 TX addresses) | 5 | found once, all source addresses returned | 4 found (≤30mi) with full address lists; 1 is buffer-only (min dist 39.6mi) correctly excluded at radius 30 | PASS |
| TX + out-of-state | 3 | found via TX address; OOS address also returned | 3/3 found; OOS addresses present in results | PASS |
| Multiple ZIPs (≥3) | 3 | found once, all ZIPs present | via multi-TX set membership | PASS |
| Multiple phones (≥2 distinct) | 3 | phones stay attached to their own addresses | verified in source↔DB fidelity + returned addresses | PASS |
| Near boundary inside (27–30mi centroid) | 3 | included at radius 30 | 3/3 found (27.1 / 27.1 / 27.3mi) | PASS |
| Buffer only (30–40mi centroid) | 3 | excluded at radius 30, retained in DB | 3/3 excluded from geo search; records present in DB (and findable via `get_provider`) | PASS |
| Facilities, multiple addresses | 3 | as providers | 2 found within 30mi (58/58 and 3/3 addresses); 1 correctly excluded by distance (39.3mi) | PASS |
| Candidate ZIP with no addresses (75011) | 1 | 0 results | 0 | PASS |

## Illustrative case (TX + out-of-state)

Provider `1003780370` (Emily Barr) — source addresses: Dallas, TX 75244
(469-466-7420) and Fulton, MO 65251 (573-556-5791). Geo search (Allen, 30mi)
returns the provider **once**, with **both** addresses and their correct
per-address phones, and `distance: {basis:"zip_centroid", distance_miles:15.68,
within_radius:true}` (the Dallas centroid distance). The MO address does not
disqualify the TX location, and no address is dropped from the response.

## Caveats (informational, by design)

- Distance is a single minimum value per provider, not per-address; the
  response does not say which address produced it.
- "Near the boundary" is centroid-based: a provider at 29mi centroid distance
  may have an actual street address slightly beyond 30mi (and vice versa).
  The 10-mile candidate buffer exists precisely so such records are retained
  in the DB even when a given radius search excludes them.
- Exact-city filtering helps scoping, but a provider can still appear under a
  city filter via any one of its addresses (same-address EXISTS semantics:
  city/state/ZIP conditions must all hold on a single address row).
