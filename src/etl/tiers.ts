/**
 * Countries and subdivisions, defined once for both runtimes.
 *
 * The CLI reads dr5hn and GeoNames off a disk; the Workflow fetches them over
 * HTTP. Two transports for one format — and the moment each owns its own column
 * indices and its own locale list they drift, which is the shape of every bug
 * this repository has recorded.
 *
 * `src/etl/geonames.ts` does the same job for cities. This is the other two tiers.
 */

import { isLanguageTag } from "../../scripts/lib/sources.ts"
import type { RawPlace, RawName } from "./geonames.ts"

/**
 * Region codes ICU will happily name that are not countries anyone picks from.
 *
 * Enumerating every two-letter code and keeping whatever CLDR names produces a
 * list with Germany in it twice — once as DE and once as DD, East Germany — plus
 * Serbia three times, the Euro zone, the United Nations, and two pseudo-locales
 * used for testing that render as 疑似アクセント. It looked fine in a JSON
 * response and was obvious the moment a human opened the dropdown.
 *
 * Two groups, and they are excluded for different reasons:
 *
 *   Deprecated ISO codes still carried by CLDR for historical data — every one of
 *   these is a synonym for a country already in the list, so keeping them is a
 *   duplicate rather than a country.
 *
 *   Groupings and non-countries — organisations, currency unions, an unknown
 *   region, and the two pseudo-locales.
 *
 * `tests/repo/data.test.ts` holds the invariant this exists to produce: no two
 * countries share a name. A list that grows a duplicate again fails there rather
 * than in somebody's dropdown.
 */
export const NOT_A_COUNTRY = new Set([
  // Deprecated ISO 3166-1 codes: synonyms for a country already present.
  "AN","BU","CS","CT","DD","DY","FQ","FX","HV","JT","MI","NH","NQ","NT","PC","PU",
  "PZ","RH","SU","TP","UK","VD","WK","YD","YU","ZR",
  // Groupings, organisations and test regions — never a place a person is in.
  "EU","EZ","UN","QO","ZZ","XA","XB",
])

/**
 * The locales to snapshot countries in.
 *
 * ICU carries hundreds and `Intl` exposes no list of them, so this enumerates the
 * CLDR modern coverage set. It is the one place a language list exists in this
 * service, it is about what CLDR *has* rather than what any consumer wants, and a
 * locale absent here still resolves at request time from the same ICU.
 */
export const CLDR_LOCALES = [
  "af","am","ar","az","be","bg","bn","bs","ca","cs","cy","da","de","el","en","es","et","eu","fa","fi","fil",
  "fr","ga","gl","gu","he","hi","hr","hu","hy","id","is","it","ja","ka","kk","km","kn","ko","ky","lo","lt",
  "lv","mk","ml","mn","mr","ms","my","nb","ne","nl","pa","pl","ps","pt","ro","ru","si","sk","sl","sq","sr",
  "sv","sw","ta","te","th","tr","uk","ur","uz","vi","zh","zh-Hant","zu",
]


export function* countryPlaces(): Generator<RawPlace> {
  const codes: string[] = []
  for (let a = 65; a <= 90; a++) for (let b = 65; b <= 90; b++) codes.push(String.fromCharCode(a, b))
  const english = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" })
  for (const code of codes) {
    if (NOT_A_COUNTRY.has(code)) continue
    const pivot = english.of(code)
    if (!pivot) continue
    const names: RawName[] = []
    for (const locale of CLDR_LOCALES) {
      const tag = locale === "tl" ? "fil" : locale
      const value = new Intl.DisplayNames([tag], { type: "region", fallback: "none" }).of(code)
      if (!value) continue
      const resolved = new Intl.DisplayNames([tag], { type: "region" }).resolvedOptions().locale
      // If ICU fell back to another language, the string is that language's, not
      // this one's. Recording it as `locale` would be a lie the size of a country.
      if (!resolved.toLowerCase().startsWith(tag.toLowerCase().split("-")[0])) continue
      names.push({ locale, value, source: "cldr", kind: "translated" })
    }
    yield { id: `country:${code}`, type: "country", pivot, names }
  }
}


/**
 * One dr5hn state row into a subdivision.
 *
 * dr5hn ships nineteen languages at 100% and a `native` endonym, which is why it
 * is the subdivision source. Its translations are machine-produced and
 * occasionally render a place name as the common noun it collides with — Brazil's
 * state of Acre is `エーカー` in Japanese and `فدان` in Arabic, both the unit of
 * area — so `kind: "translated"` here means *a source called this a translation*
 * and never *a human has read it*.
 */
export function parseSubdivisionRow(row: Record<string, unknown>): RawPlace | null {
  const code = String(row.iso3166_2 ?? `${row.country_code}-${row.iso2}`)
  const pivot = String(row.name ?? "")
  if (!pivot || !code || code.includes("undefined")) return null

  const names: RawName[] = []
  const native = row.native as string | undefined
  // `und` — the endonym without a language tag. dr5hn does not say which language
  // it is in, and guessing from the country would be wrong for every bilingual one.
  if (native && native !== pivot) names.push({ locale: "und", value: native, source: "dr5hn", kind: "native" })

  for (const [tag, value] of Object.entries((row.translations ?? {}) as Record<string, string>)) {
    if (!value) continue
    /**
     * Kept as dr5hn spells them — `zh-CN`, `pt-BR`.
     *
     * A consumer asking for `zh` reaches them through locale negotiation, and the
     * merge canonicalises the tag anyway. Rewriting somebody else's tags at read
     * time is how a wrong mapping becomes silent.
     */
    names.push({ locale: tag, value, source: "dr5hn", kind: value === pivot ? "romanised" : "translated" })
  }

  return {
    id: `subdivision:${code}`,
    type: "subdivision",
    pivot,
    country: String(row.country_code ?? ""),
    parent: `country:${row.country_code}`,
    lat: Number(row.latitude) || undefined,
    lon: Number(row.longitude) || undefined,
    wikidata: (row.wikiDataId as string) || undefined,
    names,
  }
}

/**
 * Names off an OpenStreetMap admin relation, keyed by the code it carries.
 *
 * The join is exact and needs no matching: OSM's `ISO3166-2` tag **is** our
 * subdivision id — `BR-SP` either way. No coordinates, no name similarity, no
 * threshold to tune.
 *
 * It earns its place by covering what dr5hn does not. dr5hn has nineteen
 * languages and none of them are Thai, Vietnamese, Indonesian, Swahili, Hebrew,
 * Greek or Bengali; OSM has all of those.
 */
export function osmSubdivision(element: { tags?: Record<string, string> }): { id: string; names: RawName[] } | null {
  const code = element.tags?.["ISO3166-2"]
  if (!code) return null
  const names: RawName[] = []
  for (const [tagKey, value] of Object.entries(element.tags ?? {})) {
    if (!tagKey.startsWith("name:") || !value) continue
    const locale = tagKey.slice("name:".length)
    // `name:prefix:xx` and similar are qualified variants, not plain names.
    if (locale.includes(":") || !isLanguageTag(locale)) continue
    names.push({ locale, value, source: "osm", kind: "translated" })
  }
  return names.length ? { id: `subdivision:${code}`, names } : null
}

/**
 * `TH.40` → `subdivision:TH-40`, from one row of GeoNames' admin1 codes.
 *
 * The bridge that lets the alternate-names pass reach subdivisions at all: that
 * file is keyed by GeoNames id and ours are keyed by ISO 3166-2, and this row is
 * the only place the two are written down together.
 */
export function parseAdmin1Row(line: string): { geonameId: string; id: string } | null {
  const [code, , , geonameId] = line.split("\t")
  if (!code || !geonameId) return null
  return { geonameId, id: `subdivision:${code.replace(".", "-")}` }
}

/**
 * GeoNames' admin1 code to our subdivision id — the join the cascade needs.
 *
 * Cities carry a GeoNames admin1 code (`AU.02`); subdivisions are keyed by
 * ISO 3166-2 (`AU-NSW`). Those are different systems, and nothing was converting
 * between them, so a city's `parent_id` pointed at a subdivision that did not
 * exist. **46,531 of 69,700 cities — 67% — were orphaned that way**, and
 * selecting a state in the picker returned nothing for most of the world.
 *
 * ## Why this does not join on the code
 *
 * The first repair did, via dr5hn's `fips_code` and `iso2`, and it moved the
 * orphan count to zero while quietly filing **Paris under Aude**. GeoNames' `FR.11`
 * is Île-de-France — the INSEE *region* number — and ISO's `FR-11` is Aude, a
 * *département*. Same two characters, different administrative level, no error
 * anywhere: the foreign key was satisfied because the row it pointed at existed.
 * Marseille and Nice landed in Seine-Saint-Denis, Lyon in Vaucluse.
 *
 * That is the lesson worth keeping. A referential constraint proves a parent
 * exists; it cannot prove it is the *right* parent. Numeric codes from two
 * different registries will collide silently, and a join that relies on them is
 * guessing with a straight face.
 *
 * So the join is on the **name GeoNames publishes for the code**, from
 * `admin1CodesASCII.txt` — the one place where GeoNames writes down what `FR.11`
 * actually means. "Île-de-France" matches dr5hn's Île-de-France whatever either
 * side numbers it, and folding accents and case makes "Ile-de-France" match too.
 *
 * Codes remain as a fallback for the rows where the names genuinely differ, and
 * in the order their namespaces are trustworthy: `iso3166_2` is the same registry
 * on both sides, `fips_code` is the one GeoNames actually derives from, and bare
 * `iso2` is last because it is the one that produced Paris-in-Aude.
 */
export function admin1Index(
  rows: Record<string, unknown>[],
  /** `admin1CodesASCII.txt` as `[code, name, asciiName, geonameId]` rows. */
  admin1: string[][] = [],
): Record<string, string> {
  const out: Record<string, string> = {}

  /** Per country, every dr5hn subdivision name folded to something comparable. */
  const byName = new Map<string, string>()
  const idFor = (row: Record<string, unknown>, country: string) =>
    `subdivision:${row.iso3166_2 ?? `${country}-${row.iso2}`}`

  for (const row of rows) {
    const country = String(row.country_code ?? "")
    if (!country) continue
    const id = idFor(row, country)
    for (const label of [row.name, row.native, row.state_code]) {
      if (typeof label !== "string" || !label) continue
      const key = `${country}/${foldName(label)}`
      // First writer wins: dr5hn lists regions before departments for France, and
      // where two levels share a name the coarser one is the better parent for a
      // city whose finer placement we do not know.
      if (!byName.has(key)) byName.set(key, id)
    }
  }

  /**
   * Names first, and only for codes GeoNames has actually published.
   *
   * A code GeoNames never emits cannot appear on a city row, so indexing it would
   * add a mapping that can only ever be wrong if it collides with a real one.
   */
  for (const [code, name, asciiName] of admin1) {
    if (!code || !code.includes(".")) continue
    const country = code.slice(0, code.indexOf("."))
    for (const label of [name, asciiName]) {
      if (!label) continue
      const hit = byName.get(`${country}/${foldName(label)}`)
      if (hit) {
        out[code] = hit
        break
      }
    }
  }

  /**
   * Codes, weakest last, and never over a name match.
   *
   * `iso3166_2` is the same registry on both sides. `fips_code` is the one
   * GeoNames actually derives its admin1 codes from, which is why `AU.02` finds
   * New South Wales. Both are joins.
   *
   * A bare **numeric** `iso2` is not a join, it is a coincidence, and it is the
   * single mechanism behind every mis-filing measured here: `FR.11` put Paris in
   * Aude, `FR.53` put Brittany's cities in Mayenne, `UA.12` sent Kyiv to
   * Dnipropetrovsk, `VN.01` sent Hanoi to An Giang 1,194km away, and `PH.11` sent
   * the Davao Region to Bohol. 1,931 cities in the wrong region, all of them
   * because two registries number things from one and nobody said they had to
   * agree.
   *
   * An *alphabetic* `iso2` is kept: `US.AL` meeting `AL` is Alabama in both
   * systems, and letters do not collide the way small integers do.
   */
  const numeric = /^[0-9]+$/
  const alpha = (code: unknown) => (typeof code === "string" && code && !numeric.test(code) ? code : undefined)
  for (const row of rows) {
    const country = String(row.country_code ?? "")
    if (!country) continue
    const id = idFor(row, country)
    const iso = typeof row.iso3166_2 === "string" ? row.iso3166_2.split("-")[1] : undefined
    for (const code of [alpha(iso), row.fips_code, alpha(row.iso2)]) {
      if (typeof code !== "string" || !code) continue
      const key = `${country}.${code}`
      if (!(key in out)) out[key] = id
    }
  }

  return out
}

/**
 * A subdivision name reduced to what two registries can be expected to agree on.
 *
 * Accents differ ("Île-de-France" against GeoNames' ASCII "Ile-de-France"),
 * punctuation differs ("Baja California Sur" against "Baja-California-Sur"), and
 * case is arbitrary. Everything else is left alone: this is a join key, not a
 * fuzzy match, and two genuinely different names must stay different.
 */
function foldName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
}
