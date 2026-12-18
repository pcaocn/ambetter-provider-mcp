# Healthcare System MCP Overview

Four MCP servers that work together to answer different parts of a healthcare question:
what a procedure costs, what clinical evidence says, who a provider is, and whether a
provider is listed in an insurance network.

Documented: 18 December 2026.

| MCP | Focus | Ownership / transport | Best for |
|---|---|---|---|
| **CostKits** | Healthcare economics and cost transparency | Third-party remote service | Procedure price estimates, billing components, patient liability, and insurance coverage rules |
| **Medical** | Medical knowledge and clinical evidence | Third-party, running locally | Drug labels and safety, clinical literature, guidelines, trials, and public-health statistics |
| **NPI Providers** | Provider identity and taxonomy | Third-party | Verifying provider identity, NPI records, licenses, specialties, and practice locations |
| **Ambetter Provider** | Insurance-network directory | This project, TypeScript | Searching Ambetter/Centene providers and facilities by location, plan identifier, and coverage year |

---

## 1. CostKits MCP

**Purpose:** healthcare economics and cost transparency.

CostKits estimates medical procedure costs, provider prices, patient liability, and
insurance coverage rules. Its data is built from hospital price-transparency files, CMS
data, and other sources.

**Access:** remote MCP endpoint — <https://mcp.costkits.com/mcp>. Current documentation
advertises no account or API key for the remote service, although some capabilities have
plan restrictions.

**Tools include:**

- `estimate_procedure_cost` — typical allowed-amount ranges by procedure and state.
- `calculate_liability` — patient share given a plan snapshot.
- `full_estimate` — procedure ontology, costs, providers, and liability in one call.
- `find_providers` / `get_provider` — facility lists by procedure and provider profiles by NPI.
- `get_coverage` / `list_carriers` — coverage rules and supported carriers.
- Supporting tools for bill comparison and hospital financial-assistance screening.

**Example tested result:** colonoscopy in Texas (75013) returned an estimated allowed
amount of **$2,354 low / $3,049 median / $3,744 high** (2026-Q1 data vintage), with
separate facility, physician, anesthesia, and pathology components and a risk flag that a
screening can be reclassified as diagnostic if a polyp is found.

**Important caveats:** estimates are typical allowed amounts, **not quotes or guaranteed
prices**. Carrier coverage data is not available for every carrier; unavailable coverage
returns an explicit error rather than invented rules.

Reference: CostKits agent documentation (costkits.com).

---

## 2. Medical MCP

**Purpose:** medical knowledge and clinical evidence.

**Repository:** [JamesANZ/medical-mcp](https://github.com/JamesANZ/medical-mcp), third-party,
running locally. Current public repository version: **2.1.0**.

**Capabilities include:**

- Drug information and regulatory labels (FDA, DailyMed, TGA, Health Canada, EMA).
- FDA adverse events, recalls, and shortages.
- RxNorm drug nomenclature.
- PubMed and medical literature search, including article details.
- Clinical guidelines and clinical trials (ClinicalTrials.gov).
- WHO health statistics.
- Pediatric literature, guidelines, and pediatric drug labeling.
- Health checks and caching.
- Google Scholar / Semantic Scholar and optional Monid/TinyFish integrations.

**Example tested results:**

- A metformin search returned FDA application records (sponsor, form, route, ANDA number)
  and DailyMed label records with SETIDs.
- A hypertension guidelines search returned the **2025 AHA/ACC Guideline for the
  Prevention, Detection, Evaluation, and Management of High Blood Pressure in Adults**
  (PMID 40815242), plus Hypertension Canada 2025, ESC 2024, and WHO 2022 guidance.

**Important caveat to preserve:** evidence-grade labels are automatic classifications from
article titles and abstracts, **not independent assessments of research quality**. Optional
Monid functionality requires an API key; the core medical data sources have free-access paths.

---

## 3. NPI Providers MCP

**Purpose:** provider identity and specialty taxonomy.

**Repository:** [cyanheads/npi-providers-mcp-server](https://github.com/cyanheads/npi-providers-mcp-server),
third-party. Current public version: **0.5.2**.

**Three primary tools:**

- `npi_search_providers` — search physicians and organizations by name, specialty, and location.
- `npi_get_provider` — retrieve detailed NPPES records for one or more NPIs.
- `npi_lookup_taxonomy` — resolve NUCC specialty codes and hierarchy.

It uses the official **CMS NPPES API** and a bundled **NUCC taxonomy** code set, and supports
local STDIO and hosted Streamable HTTP transports.

**Strengths:** NPI lookup validates check digits, distinguishes not-found results from
upstream errors, and handles pagination honestly (including the registry's first-1200-match
window). Records include all taxonomies with license numbers/states, practice addresses,
phone/fax, credentials, enumeration/update dates, and active/deactivated status.

**Example tested results:**

- A cardiologist search in Allen, TX returned four active NPI records (Saleem Akbar, Kamakki
  Janni Renee Banks, K.Banks M.D. PLLC, and Tarun Kadaru).
- Direct NPI lookups returned Arun K. Padala's interventional cardiology taxonomies and TX
  license P8967, and Muhammad Marouf Chaudhry's cardiovascular disease taxonomy and TX
  license P2968.

**Limitation:** NPI data does not prove board certification, current clinical competence, or
insurance-network participation. NPPES is an identity registry, not a plan directory.

---

## 4. Ambetter Provider MCP

**Purpose:** actual Ambetter insurance-network directory searches.

**Repository:** [pcaocn/ambetter-provider-mcp](https://github.com/pcaocn/ambetter-provider-mcp) —
this project, TypeScript. Current public version: **1.3.0**.

This is the most specialized of the four servers:

- Uses Ambetter/Centene's **official machine-readable JSON index and provider/facility shards**.
- Searches individual providers and facilities by name, specialty, NPI, ZIP, city/state, and distance.
- Checks plan identifiers (bare HIOS IDs) and plan coverage years.
- Builds a **local SQLite geographic database** for fast repeated queries.
- Refreshes incrementally using each shard's **ETag and Last-Modified** headers.
- Supports **CSV and Excel exports** with explicit missing-data flags.

**Architecture:** official index → selective shard downloads → parallel ingestion → SQLite →
local queries. Current public README documents four concurrent downloads, five shards per
parallel job, a **20-mile default search radius** (with a city-center candidate gate), and a
**seven-day freshness policy**.

**Example tested result:** an exact-city Allen, TX cardiology search for Streamlined VALUE
Silver 2027 returned **Muhammad Marouf Chaudhry, MD** (NPI 1194973701, 945 Stockton Dr Unit
7140, Allen, TX 75013, 214-547-0650), listed for bare HIOS `87226TX0060015` in 2027 at the
PREFERRED tier, with `exact_member_variant_verified: false` preserved in the response.

**Crucial limitation:** Ambetter directory inclusion is **not proof of participation in a
particular member-facing plan variant**. The source stores bare HIOS IDs, not the `-06`
variant suffix, and results carry this warning explicitly.

---

## How they work together

| Question | Best MCP |
|---|---|
| "What will this procedure cost near me?" | CostKits |
| "What does the evidence or drug label say? Any recalls or trials?" | Medical |
| "Who is this NPI really, and what is their official specialty/license?" | NPI Providers |
| "Which Ambetter providers/facilities near me list my plan?" | Ambetter Provider |

**Verified identity is not verified coverage.** NPPES and Ambetter are different sources:
NPPES records do not prove Ambetter participation, and Ambetter directory addresses and plan
listings can differ from NPPES. Use **NPI Providers** to verify identity and **Ambetter
Provider** to check plan-specific directory listings. Use **Medical** for evidence and drug
safety, and **CostKits** for price estimates and coverage-rule summaries.
