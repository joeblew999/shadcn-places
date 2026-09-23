/**
 * Merged rows into a database.
 *
 * Writes SQL rather than talking to D1 directly, because `wrangler d1 execute
 * --file` does the bulk load in one command where the binding API would need
 * thousands of batched inserts.
 *
 * It used to say a Worker "cannot do it at all — the import path is CLI-only".
 * That is false. Wrangler itself calls `POST /d1/database/{id}/import`:
 * `init-upload` with a filename and etag returns an `upload_url`, you PUT the
 * SQL, then `ingest` and poll. Plain HTTP, and a Worker can make it.
 *
 * The file this produces is therefore the input to *either* path — `wrangler d1
 * execute` from a laptop today, and the same bytes through the import API from a
 * Workflow.
 *
 * So this produces a file. `wrangler d1 execute places --file=.build/load.sql`
 * applies it locally or remotely, and the same file is what a stranger runs to
 * stand up their own copy — which is also how ODbL's share-alike gets satisfied
 * by something a person can actually use.
 *
 * Statements are batched rather than one-per-row because D1 rejects a statement
 * over its length limit and accepts very few very large ones far faster than very
 * many small ones. 500 is comfortably inside both bounds.
 */

import { join } from "node:path"
import { createWriteStream, mkdirSync } from "node:fs"
import { gunzipSync } from "node:zlib"
import { existsSync, readFileSync } from "node:fs"
import { resolve as resolvePath } from "node:path"
import { records } from "../lib/ndjson.ts"
import { baseline } from "./baseline.ts"
import { classifyScript, isLatinScript } from "../lib/sources.ts"
import type { MergedPlace } from "./merge.ts"

const OUT = process.env.PLACES_OUT ?? ".build"
const BATCH = 500

/** SQLite string literal. Doubling the quote is the whole of the escaping. */
const q = (v: string) => `'${v.replace(/'/g, "''")}'`
const n = (v: number | null | undefined) => (v === undefined || v === null || Number.isNaN(v) ? "NULL" : String(v))
const s = (v: string | null | undefined) => (v === undefined || v === null || v === "" ? "NULL" : q(v))

/**
 * What the last publish held for each place: its attributes, and its names.
 *
 * The basis for a delta. `data/` is what we last vouched for and what the diff
 * already compares against, so reusing it costs nothing and cannot drift from the
 * thing being compared.
 *
 * Two keys rather than one because they gate different writes. A changed name
 * means "delete this place's names and write them again"; a changed attribute
 * means "update the place row". Most syncs move one and not the other, and
 * conflating them would rewrite a million name rows to correct a parent.
 */
function published(tier: string): Map<string, { place: string; names: string }> | null {
  // Through `baseline()`: the database moved to R2 and only its manifest is
  // committed, so "the last publish" is a checksum-verified download that is
  // cached after the first fetch rather than a file that is always there.
  const bytes = baseline(`${tier}.ndjson.gz`)
  if (!bytes) return null
  const out = new Map<string, { place: string; names: string }>()
  for (const line of gunzipSync(bytes).toString("utf8").trimEnd().split("\n")) {
    if (!line) continue
    const p = JSON.parse(line) as MergedPlace
    out.set(p.id, { place: placeKey(p), names: nameKey(p) })
  }
  return out
}

/** Every name of a place as one string. Order-independent, so a reshuffle is not a change. */
const nameKey = (p: MergedPlace) =>
  p.names.map((n) => `${n.locale}\u0001${n.value}\u0001${n.kind}\u0001${n.source}`).sort().join("\u0002")

/**
 * Everything about a place that is *not* a name.
 *
 * This did not exist, and its absence is the most expensive defect this
 * repository has recorded. The delta compared names, found them identical,
 * declared the place "unchanged" and skipped it — while what had actually changed
 * was its `parent_id`. And it never got that far: delta mode discarded every
 * `place` row before writing (`placeRows.length = 0`), so the `place` table stayed
 * frozen at whatever the last *full* load left behind, however many syncs ran
 * afterwards.
 *
 * The visible cost was 46,531 cities hanging off subdivisions that do not exist,
 * a picker answering "no cities in this country" for two thirds of the world, and
 * a fix that was verified locally, deployed, reported as deployed, and could not
 * possibly have taken effect. Repairing the *data* was a fifteen-line index.
 * Repairing **not noticing** is this function and the foreign key on
 * `place.parent_id`, and it is the second that matters — the data will be wrong
 * again, and next time the database will refuse it.
 *
 * Spelled out column by column rather than `JSON.stringify(p)`, which would also
 * hash `names` and mark every place changed whenever any name moved, turning
 * every delta back into a full load. A column added to the schema must be added
 * here too, or this bug returns exactly as it was.
 */
const placeKey = (p: MergedPlace) =>
  [p.type, p.pivot, p.parent ?? "", p.country ?? "", p.lat ?? "", p.lon ?? "", p.population ?? "", p.wikidata ?? ""].join(
    "\u0001",
  )

export async function load(argv: string[]): Promise<void> {
  const tiers = argv.filter((a) => !a.startsWith("--"))
  const wanted = tiers.length ? tiers : ["countries", "subdivisions", "cities"]
  const delta = argv.includes("--delta")
  mkdirSync(OUT, { recursive: true })
  const path = join(OUT, "load.sql")
  const out = createWriteStream(path)

  out.write("-- Generated by `places load`. Apply with:\n")
  out.write("--   wrangler d1 execute places --file=.build/load.sql\n")
  out.write("-- Data licence: ODbL-1.0. See LICENSE-DATA before redistributing.\n\n")
  /**
   * No BEGIN TRANSACTION, and this is not an oversight.
   *
   * Local D1 accepts it. Remote D1 refuses: "To execute a transaction, please use
   * the state.storage.transaction() APIs instead of the SQL BEGIN TRANSACTION" —
   * because a D1 database is a Durable Object and it coalesces writes itself. So
   * a file that loads perfectly against `--local` fails against `--remote`, which
   * is the worst kind of divergence: the one you find after the local run gave
   * you confidence.
   *
   * The load is therefore not atomic. It is made safe by ordering instead —
   * deletes first, every place, then every name — so a partial failure leaves a
   * subset rather than a database with names pointing at places that are not
   * there.
   */
  // Idempotent: re-running a load must replace rather than accumulate, or a
  // refresh doubles the table and every count silently becomes wrong.
  //
  // A delta cannot DELETE from `place` — that would cascade into every name row
  // it is trying not to touch — so it upserts instead. It used to skip the table
  // altogether, which is not the same thing at all: `parent_id` is a place column,
  // the cascade rides on it, and no sync could change it. See `placeKey` above.
  //
  // `coverage` is always rebuilt: it is derived, small, and wrong if stale.
  out.write(delta ? "DELETE FROM coverage;\n\n" : "DELETE FROM coverage;\nDELETE FROM name;\nDELETE FROM place;\n\n")

  let places = 0
  let names = 0
  let changed = 0
  let unchanged = 0
  let placesChanged = 0
  const flush = (table: string, columns: string, rows: string[], suffix = "") => {
    if (!rows.length) return
    out.write(`INSERT INTO ${table} (${columns}) VALUES\n${rows.join(",\n")}${suffix};\n`)
    rows.length = 0
  }

  /**
   * A delta rewrites the place row rather than inserting it.
   *
   * The row is already there — a delta never deletes from `place` — so a bare
   * INSERT would fail on the primary key. Every column is listed: an omission here
   * is a column that silently cannot be corrected by a sync, which is precisely
   * the failure this whole change exists to repair.
   */
  const PLACE_COLUMNS = "id,type,pivot,parent_id,country_code,lat,lon,population,wikidata_id"
  const PLACE_UPSERT = delta
    ? `\nON CONFLICT(id) DO UPDATE SET type=excluded.type,pivot=excluded.pivot,parent_id=excluded.parent_id,` +
      `country_code=excluded.country_code,lat=excluded.lat,lon=excluded.lon,population=excluded.population,` +
      `wikidata_id=excluded.wikidata_id`
    : ""

  /**
   * Every place before any name. Two passes, not one interleaved.
   *
   * `name.place_id` references `place.id`, and batching both in one pass emits a
   * name batch whenever it fills — which can be before the batch holding its
   * place. D1 rejected the whole file with `FOREIGN KEY constraint failed` and
   * named no row, which is a long way from the actual mistake. `PRAGMA
   * foreign_keys=OFF` would also have silenced it, and would have been the wrong
   * fix: the constraint was right and the order was wrong.
   *
   * A second pass over NDJSON is cheap because nothing is held in memory.
   */
  /**
   * What script each locale's names are actually written in.
   *
   * Accumulated during the place pass because it visits every record even in
   * delta mode, so this costs a regex per name and no extra read of the file.
   * The answer is written into `coverage.latin` below, which is what makes it one
   * answer shared by the merge, the Worker and the refresh rather than three
   * runtimes each asking `Intl` and getting their own.
   */
  const script = new Map<string, { n: number; latin: number }>()

  /**
   * The last publish, per tier, read once and used by both passes.
   *
   * Held rather than re-read because the name pass needs the same map and
   * gunzipping plus parsing 1.2 million records twice is a minute of nothing.
   */
  const baselines = new Map<string, Map<string, { place: string; names: string }> | null>()
  /** Which ids the sources still carry, so a delta can spot what has gone. */
  const present = new Set<string>()

  const placeRows: string[] = []
  for (const tier of wanted) {
    const before = delta ? published(tier) : null
    baselines.set(tier, before)
    if (delta && !before) {
      console.log(`  ${tier}: nothing published to compare against — writing in full`)
    }
    for await (const p of records<MergedPlace>(join(OUT, `${tier}.merged.ndjson`))) {
      places++
      for (const nm of p.names) {
        // `und` is the script-neutral romanisation and would drag every count
        // toward Latin; it is excluded everywhere else for the same reason.
        if (nm.locale === "und") continue
        const seen = script.get(nm.locale) ?? { n: 0, latin: 0 }
        seen.n++
        if (isLatinScript(nm.value)) seen.latin++
        script.set(nm.locale, seen)
      }
      if (delta) present.add(p.id)
      // Unchanged attributes: nothing to write. Names are compared separately in
      // the pass below, because a place whose name moved still has the same row.
      if (before && before.get(p.id)?.place === placeKey(p)) continue
      if (before) placesChanged++
      placeRows.push(
        `(${q(p.id)},${q(p.type)},${q(p.pivot)},${s(p.parent)},${s(p.country)},${n(p.lat)},${n(p.lon)},${n(p.population)},${s(p.wikidata)})`,
      )
      if (placeRows.length >= BATCH) flush("place", PLACE_COLUMNS, placeRows, PLACE_UPSERT)
    }
  }
  flush("place", PLACE_COLUMNS, placeRows, PLACE_UPSERT)

  const nameRows: string[] = []
  for (const tier of wanted) {
    /**
     * In delta mode, only places whose names actually moved.
     *
     * A full load rewrites 1.2 million name rows and five million row-writes to
     * remote D1 — three to six minutes — to add names for a handful of languages.
     * Almost every row is identical to the one it replaces.
     *
     * So compare against the last publish and touch only what changed. The
     * DELETEs are per place rather than table-wide, which is what makes this a
     * delta rather than a smaller full load.
     */
    const before = baselines.get(tier) ?? null
    for await (const p of records<MergedPlace>(join(OUT, `${tier}.merged.ndjson`))) {
      if (before) {
        if (before.get(p.id)?.names === nameKey(p)) { unchanged++; continue }
        changed++
        out.write(`DELETE FROM name WHERE place_id = ${q(p.id)};\n`)
      }
      for (const nm of p.names) {
        names++
        nameRows.push(`(${q(p.id)},${q(nm.locale)},${q(nm.value)},${q(nm.source)},${q(nm.kind)})`)
      }
      if (nameRows.length >= BATCH) flush("name", "place_id,locale,value,source,kind", nameRows)
    }
  }
  flush("name", "place_id,locale,value,source,kind", nameRows)

  /**
   * Places the sources no longer carry.
   *
   * A full load gets this free — it empties both tables first. A delta does not,
   * and without this a place that disappeared upstream would linger in D1 for
   * ever, still served, with names frozen at whatever it had on the day it went.
   *
   * Reverse tier order — cities, then subdivisions, then countries — because
   * `place.parent_id` is now a real foreign key and a parent cannot leave before
   * its children. If a subdivision is dropped while its cities remain, this fails
   * the load rather than orphaning them, and that is the intended behaviour: an
   * inconsistent tree is a bug in the merge and it should stop here, loudly,
   * instead of arriving in production as an empty dropdown.
   */
  let removed = 0
  for (const tier of [...wanted].reverse()) {
    const before = baselines.get(tier)
    if (!before) continue
    for (const id of before.keys()) {
      if (present.has(id)) continue
      removed++
      out.write(`DELETE FROM name WHERE place_id = ${q(id)};\nDELETE FROM place WHERE id = ${q(id)};\n`)
    }
  }

  /**
   * Coverage, computed here rather than per request.
   *
   * One INSERT ... SELECT at load time replaces a 1.18-million-row aggregate on
   * every call to /api/matrix and /api/locales. Written as SQL rather than
   * computed in TypeScript so that anyone who loads these dumps into their own
   * SQLite gets the same table without running our ETL.
   */
  out.write(`
INSERT INTO coverage (locale, type, named, real)
SELECT n.locale, p.type, COUNT(*),
       SUM(CASE WHEN n.kind IN ('translated','native','override') THEN 1 ELSE 0 END)
  FROM name n JOIN place p ON p.id = n.place_id
 WHERE n.locale != 'und'
 GROUP BY n.locale, p.type;
`)

  /**
   * Which locales a Latin string does not serve, decided here and only here.
   *
   * `coverage.latin` defaults to 1, so this marks the exceptions. Emitted as a
   * literal list rather than computed in SQL because the question is "what script
   * is this written in", and SQLite has no Unicode script property — but also
   * because it must be *decided once*. `Intl.Locale#maximize` answers differently
   * in Bun, in Node and in workerd, and the merge, the tests and the Worker were
   * each asking it separately.
   *
   * Anyone loading these dumps into their own SQLite gets the column with the
   * values we used, which is the point: the coverage numbers in the file mean the
   * same thing as the coverage numbers we serve.
   */
  const nonLatin = [...script]
    .filter(([locale, observed]) => !classifyScript(locale, observed))
    .map(([locale]) => locale)
    .sort()
  if (nonLatin.length) {
    // Chunked: the list is a few hundred locales and D1 rejects an over-long
    // statement, which is the same reason the inserts above are batched.
    for (let i = 0; i < nonLatin.length; i += BATCH) {
      const slice = nonLatin.slice(i, i + BATCH).map(q).join(",")
      out.write(`UPDATE coverage SET latin = 0 WHERE locale IN (${slice});
`)
    }
  }
  console.log(`  ${nonLatin.length} of ${script.size} locales need a non-Latin script to read`)
  out.write("\n-- no COMMIT: see the note above on remote D1 and transactions\n")
  await new Promise<void>((resolve) => out.end(resolve))

  if (delta) {
    // Places and names counted separately, because they move independently and
    // reporting only one of them is how a frozen `place` table went unnoticed.
    console.log(
      `  delta: ${placesChanged.toLocaleString()} place rows updated, ${removed.toLocaleString()} removed`,
    )
    console.log(`  delta: ${changed.toLocaleString()} places renamed, ${unchanged.toLocaleString()} untouched`)
    console.log(`  ${names.toLocaleString()} name rows to write → ${path}`)
  } else {
    console.log(`  ${places.toLocaleString()} places, ${names.toLocaleString()} names → ${path}`)
  }
  console.log("\nApply it with:")
  console.log("  wrangler d1 execute places --local  --file=.build/load.sql")
  console.log("  wrangler d1 execute places --remote --file=.build/load.sql")
}
