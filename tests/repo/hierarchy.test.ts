/**
 * The cascade: country → subdivision → city, and the joins that build it.
 *
 * Every test here is a post-mortem. The cascade is the whole product — a picker
 * that cannot go from Australia to New South Wales to Sydney is not a places
 * service — and it broke three separate times without a single test failing,
 * because nothing here asserted the *shape* of the tree, only its size.
 *
 *   1. Cities were parented on GeoNames' admin1 code (`subdivision:AU-02`) while
 *      subdivisions are keyed by ISO 3166-2 (`AU-NSW`). 46,531 of 69,700 cities —
 *      67% — pointed at a row that does not exist. Every count stayed plausible.
 *
 *   2. The repair joined the two systems *by code*, which drove the orphan count
 *      to zero and filed **Paris under Aude**: GeoNames' `FR.11` is Île-de-France
 *      and ISO's `FR-11` is a département four hundred miles south. A foreign key
 *      cannot catch that, because the row it points at is real.
 *
 *   3. `load --delta` never wrote the `place` table at all, so neither the break
 *      nor the repair could reach D1. A sync reported success and changed nothing.
 *
 * The lesson the tests encode: count the orphans, *and* check that a named place
 * lands in the region it is actually in.
 */

import { describe, it, expect } from "vitest"
import { admin1Index } from "../../src/etl/tiers.ts"
import { parseCityRow } from "../../src/etl/geonames.ts"

/**
 * dr5hn's states as the fields this join reads them.
 *
 * France is the whole argument in four rows: ISO gives `FR-11` to Aude, a
 * département, while GeoNames uses INSEE's region number where `11` means
 * Île-de-France. Both are correct in their own registry and matching them to each
 * other is nonsense.
 */
const STATES = [
  { country_code: "FR", iso3166_2: "FR-IDF", iso2: "IDF", name: "Île-de-France" },
  { country_code: "FR", iso3166_2: "FR-11", iso2: "11", name: "Aude", fips_code: "98" },
  { country_code: "AU", iso3166_2: "AU-NSW", iso2: "NSW", name: "New South Wales", fips_code: "02" },
  { country_code: "TH", iso3166_2: "TH-10", iso2: "10", name: "Bangkok" },
  { country_code: "TH", iso3166_2: "TH-40", iso2: "40", name: "Khon Kaen" },
  { country_code: "DE", iso3166_2: "DE-BW", iso2: "BW", name: "Baden-Württemberg" },
] as Record<string, unknown>[]

/** `admin1CodesASCII.txt` rows: code, name, ASCII name, GeoNames id. */
const ADMIN1 = [
  ["FR.11", "Île-de-France", "Ile-de-France", "3012874"],
  ["AU.02", "New South Wales", "New South Wales", "2155400"],
  ["TH.40", "Bangkok", "Bangkok", "1609350"],
  ["DE.01", "Baden-Württemberg", "Baden-Wurttemberg", "2953481"],
]

describe("joining GeoNames' admin1 codes to our subdivisions", () => {
  const index = admin1Index(STATES, ADMIN1)

  it("resolves a code to the region GeoNames says it means, not the one that shares its number", () => {
    /**
     * The Paris-in-Aude test.
     *
     * A code-only join maps `FR.11` to `subdivision:FR-11` because the numbers
     * match, and every French city in Île-de-France — Paris among them — is filed
     * under a département in Languedoc. Nothing errors: `FR-11` exists, so the
     * foreign key is satisfied and the API returns a confident wrong answer.
     */
    expect(index["FR.11"]).toBe("subdivision:FR-IDF")
    expect(index["FR.11"], "matched on the number rather than the name").not.toBe("subdivision:FR-11")
  })

  it("resolves a code whose number belongs to a different region entirely", () => {
    // GeoNames' TH.40 is Bangkok. ISO's TH-40 is Khon Kaen, 450km away. The
    // code join sent every Bangkok city to Khon Kaen and left Bangkok empty.
    expect(index["TH.40"]).toBe("subdivision:TH-10")
  })

  it("matches across accents, because GeoNames ships an ASCII column", () => {
    // `Baden-Württemberg` against `Baden-Wurttemberg`, and `Île` against `Ile`.
    // Folding is limited to accents, case and punctuation on purpose: this is a
    // join key, not a fuzzy match, and two different names must stay different.
    expect(index["DE.01"]).toBe("subdivision:DE-BW")
  })

  it("still handles the FIPS-shaped codes that are most of the world", () => {
    // GeoNames is FIPS for the majority of countries, and here the name agrees
    // with it. This is the case that was always working and must keep working.
    expect(index["AU.02"]).toBe("subdivision:AU-NSW")
  })

  it("does not invent a mapping for a code GeoNames never publishes", () => {
    // A code that cannot appear on a city row is a mapping that can only ever
    // collide with a real one.
    expect(index["FR.99"]).toBeUndefined()
  })
})

describe("what a city hangs on", () => {
  /** `cities5000.txt`: id, name, ascii, alt, lat, lon, fc, fcode, country, cc2, admin1… */
  const row = (id: string, name: string, country: string, admin1: string) =>
    [id, name, name, "", "0", "0", "P", "PPL", country, "", admin1, "", "", "", "100"].join("\t")

  const index = admin1Index(STATES, ADMIN1)

  it("puts a city in the subdivision the index resolves", () => {
    expect(parseCityRow(row("2988507", "Paris", "FR", "11"), index)!.parent).toBe("subdivision:FR-IDF")
  })

  it("falls back to the country rather than to a subdivision that does not exist", () => {
    /**
     * The rule that keeps the tree honest.
     *
     * 1,108 cities carry an admin1 code dr5hn has no row for. "We do not know
     * which region" is a true statement; `subdivision:FR-99` is not, and it is the
     * false one that made the failure invisible for so long — a dangling reference
     * looks like data until somebody clicks it.
     */
    expect(parseCityRow(row("1", "Nowhere", "FR", "99"), index)!.parent).toBe("country:FR")
  })

  it("parents on the country when GeoNames gives no admin1 at all", () => {
    expect(parseCityRow(row("2", "Somewhere", "FR", ""), index)!.parent).toBe("country:FR")
  })

  it("without an index, keeps the old shape rather than reparenting the world", () => {
    // A caller that has not been updated gets what it used to get. Silently
    // moving every city to its country would be a worse failure than the one
    // being fixed, and harder to see.
    expect(parseCityRow(row("3", "Sydney", "AU", "02"))!.parent).toBe("subdivision:AU-02")
  })
})
