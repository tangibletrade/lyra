# Catalog — video → stills + structured data

A third top-level mode, peer to Clip Farm: drop a vlog → get one **still image
per subject covered in it, each with a structured data record** pulled from
what was said. Food vlog covering 5 meals → 5 dish photos + price / quantity /
notes per dish.

Distinct from Clip Farm (CLIPFARM-SPEC.md Wave 18): farm mines *video segments*
into short-form projects. Catalog's output is **images + data**, never a video.
Different pipeline, different tables, different page. Do not extend farm.

> Naming: `/catalog`, nav button "Catalog". Names the output (a catalog of
> items, each a photo + fields) rather than the mechanism. Cheap to change —
> flag before build if "Extract"/"Harvest" reads better in the nav.

## Fields are per-run, not hardcoded

The run defines the schema. Food is a preset, not the design:

```
fields: [
  { key: "price",    label: "Price",    type: "string" },
  { key: "quantity", label: "Quantity", type: "string" },
  { key: "notes",    label: "Notes",    type: "text"   },
]
```

Presets ship for food (price/quantity/notes), tech haul (brand/model/price),
travel (place/cost/verdict). "Custom" lets you add/remove/rename rows. The
schema is passed verbatim into the extraction call and drives both the card UI
and the CSV columns — one code path, no per-niche branches.

## Pipeline (`catalog/`)

**1. Segment (`catalog/segment.ts`)** — find spans where a *distinct subject*
is being covered. Transcript utterances (existing word-level timings) grouped
into candidate spans, with scene-cut density and CLIP tag shifts as boundary
hints. Reuse the detectors in `farm/mining.ts`; do not duplicate them.

**2. Identify (`catalog/identify.ts`)** — one batched LLM call over the
transcript with the run's field schema: "here is a transcript with timings and
these fields; return each distinct subject discussed, its time span, and the
field values stated for it. Null any field not actually stated — never guess a
price." Returns `{label, startSec, endSec, fields, confidence, quotedFrom}`.
`quotedFrom` carries the transcript offsets a value came from, so the UI can
show *why* it says $14 and the user can judge it. Requires an Anthropic key
(clean NOT_CONFIGURED otherwise, per the existing chat/stub pattern).

**3. Pick the frame (`catalog/frame.ts`)** — **transcript alone picks bad
frames.** The vlogger often names the price while the camera is on their face,
not the food. So: sample N frames across the subject's span via the existing
`GET /api/projects/:id/frame?t=<sec>`, then score them with a vision call
("which of these best shows <label>, well-lit, unobstructed, in focus?").
Cheap pre-filter first — drop near-duplicate and low-variance (blurry/dark)
frames by histogram before spending a vision call. Winner is written to
`data/catalog/<runId>/<itemId>.png`.

**4. Persist** — `catalog_runs` (id, source asset ids, field schema JSON,
status, created) + `catalog_items` (run_id, label, start/end sec, fields JSON,
confidence, image path, approved, edited). Owner-scoped like every other table
(`ensureOwnerColumns`). Progress over WS `catalog:progress`, mirroring
`farm:progress`.

## REST + MCP

```
POST   /api/catalog/runs           {assetIds, fields, preset?} -> run
GET    /api/catalog/runs           list
GET    /api/catalog/runs/:id       run + items
PATCH  /api/catalog/items/:id      {fields?, label?, approved?}  (user edits)
POST   /api/catalog/items/:id/reframe  {t}  re-grab the still at a new time
GET    /api/catalog/runs/:id/export?format=zip|csv|json
DELETE /api/catalog/runs/:id
```

MCP (`mcp/tools-catalog.ts`, optional-module pattern): `runCatalog`,
`getCatalogStatus`, `listCatalogItems` — so "catalog the meals in this video"
works from Claude directly.

## Web `/catalog`

Entry: a "Catalog" button beside "Clip Farm" in the project-list header
(`apps/web/app/page.tsx:76`), same `variant="outline"` treatment.

- **Setup**: drop-zone (uploads to a dedicated catalog project, as farm does),
  field-schema editor with presets, Run.
- **Board**: card grid, one per subject — the still, editable label, one input
  per field, confidence chip, approve toggle. Every field is editable *before*
  export, because a wrong price that ships is worse than a blank one; this is
  the whole reason the board exists rather than dumping straight to files.
- **Wrong frame?** A scrubber on the card re-grabs the still at another
  timestamp (`/reframe`) without re-running the LLM.
- **Export**: ZIP (images + `data.json` + `data.csv`) or CSV/JSON alone.
  Only approved items unless "include all" is ticked.

## Verify

Stub the LLM per the existing chat/stub pattern.
- 1 test video, SAPI speech naming 3 subjects with 3 prices → run → exactly 3
  items, correct labels, prices matched to the right subject (not shifted by
  one — the classic failure), stills non-black and within each span.
- A stated-nothing subject → fields null, **not** hallucinated. Assert this
  explicitly; it is the failure mode that makes the feature untrustworthy.
- Edit a field → PATCH persists → export reflects the edit, not the original.
- `/reframe` at a new t → new image, fields untouched.
- No Anthropic key → clean NOT_CONFIGURED, no half-written run.
- Export ZIP opens; CSV columns match the run's field schema exactly.
