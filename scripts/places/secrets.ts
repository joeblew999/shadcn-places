/**
 * The deployed D1 import's Worker secrets, set from NodeWarden rather than pasted.
 *
 * The BuildDatabase Workflow imports through D1's HTTP API (src/etl/d1-import.ts)
 * and stops without CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID and D1_DATABASE_ID
 * in its env (src/etl/build.ts). They used to be set by hand with
 * `wrangler secret put`, which means a person copying a token out of the vault
 * into a prompt. Here the first two come from NodeWarden through fnox (fnox.toml)
 * and the database id from wrangler.toml, where it already is.
 *
 * Every value reaches wrangler on stdin: never an argument, a file or a line of
 * output. The two vault values are taken out of wrangler's own environment
 * first, so wrangler authenticates the way every other command here does
 * (`wrangler login`) and not with the D1 token it is storing.
 *
 *   bun run places secrets            set all three on the deployed Worker
 *   bun run places secrets --dry-run  say what would be set; read nothing
 */

import { spawnSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join, resolve as resolvePath } from "node:path"

const ROOT = resolvePath(import.meta.dirname, "../..")
const FROM_VAULT = ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]

// A regex, not a TOML parser: the tsconfig carries node's types only, and the
// one value wanted is a quoted string on a line of its own.
function databaseId(): string {
  const toml = readFileSync(join(ROOT, "wrangler.toml"), "utf8")
  const id = toml.match(/^database_id\s*=\s*"([^"]+)"/m)?.[1]
  if (!id) throw new Error("wrangler.toml has no database_id for the places database")
  return id
}

export async function secrets(argv: string[]): Promise<void> {
  const id = databaseId()
  if (argv.includes("--dry-run")) {
    console.log("would set on the deployed Worker, each through `wrangler secret put` on stdin:")
    for (const name of FROM_VAULT) console.log(`  ${name}   from NodeWarden, through fnox`)
    console.log(`  D1_DATABASE_ID   ${id}, from wrangler.toml`)
    return
  }
  // fnox.toml marks both `if_missing = "ignore"`, so an absent one arrives
  // unset rather than failing fnox; `${X:?}` stops on it, naming it only.
  const script = [
    "set -eu",
    ...FROM_VAULT.map((n) => `: "\${${n}:?is not in NodeWarden: mise run vault:set ${n}}"`),
    'token=$CLOUDFLARE_API_TOKEN account=$CLOUDFLARE_ACCOUNT_ID',
    "unset CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID",
    'printf %s "$token" | bun x wrangler secret put CLOUDFLARE_API_TOKEN',
    'printf %s "$account" | bun x wrangler secret put CLOUDFLARE_ACCOUNT_ID',
    'printf %s "$D1_DATABASE_ID" | bun x wrangler secret put D1_DATABASE_ID',
  ].join("\n")
  const res = spawnSync("fnox", ["exec", "--only", FROM_VAULT.join(","), "--", "sh", "-c", script], {
    cwd: ROOT,
    env: { ...process.env, D1_DATABASE_ID: id },
    stdio: "inherit",
  })
  if (res.error) throw res.error
  if (res.status !== 0) throw new Error("setting the Worker secrets failed")
}
