/**
 * Discover credential reference NAMES the local DSH can resolve.
 *
 * The credentials seam has no list() for references (by design); its local
 * store keeps them under `refs:` in `$DSH_HOME/.credentials.yaml`. We read only
 * those mapping keys and never return a value. The abstract service's
 * `describe()` (metadata only) confirms each name is actually configured.
 *
 * Zero package imports on purpose — see the note in `../index.js`.
 */
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

/** POSIX-identifier grammar accepted by `ctx.credentials` for a reference. */
const REF_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u

/**
 * Environment variables that plausibly hold a credential. Kept narrower than
 * "contains KEY" so the picker does not offer unrelated system variables.
 */
const CREDENTIAL_ENV_NAME =
  /(?:^|_)(?:API_?KEY|ACCESS_?KEY|SECRET|SECRET_?KEY|TOKEN|PASSWORD|PASSWD|CREDENTIALS?|PRIVATE_?KEY)(?:_|$)/iu

/** Default on-machine credential document for this DSH home. */
export function credentialStoreFile(env = process.env, home = homedir()) {
  const configured = String(env.DSH_HOME ?? '').trim()
  return join(configured || join(home, '.dsh'), '.credentials.yaml')
}

/**
 * Extract the block-mapping keys directly under top-level `refs:`.
 *
 * This intentionally ignores the records section and any indented block-scalar
 * content inside a value. Output is names only; a secret value is never
 * captured by the returned array.
 */
export function parseCredentialRefNames(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/u, '').split(/\r?\n/u)
  const names = []
  let inRefs = false
  let mappingIndent
  for (const line of lines) {
    if (!inRefs) {
      if (/^refs\s*:\s*(?:#.*)?$/u.test(line)) inRefs = true
      continue
    }
    if (line.trim().length === 0 || /^\s*#/u.test(line)) continue
    const indent = /^\s*/u.exec(line)?.[0].length ?? 0
    // A non-indented line starts the next top-level section (for example
    // `records:`), or is the end of the document.
    if (indent === 0) break
    if (mappingIndent === undefined) mappingIndent = indent
    // Lines indented deeper than the mapping are scalar content, not keys.
    if (indent !== mappingIndent) continue
    const match = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:(?:\s|$)/u.exec(line)
    if (match && !names.includes(match[1])) names.push(match[1])
  }
  return names
}

/** Whether an environment variable name looks like a usable credential ref. */
export function isCredentialEnvName(name) {
  return REF_PATTERN.test(String(name)) && CREDENTIAL_ENV_NAME.test(String(name))
}

/**
 * Names available from the local credential file and/or the launching
 * environment, paired with a non-secret source label.
 *
 * @param ctx - plugin context, used only for `credentials.describe`.
 * @param env - environment map (injectable for tests).
 * @param home - home directory fallback when DSH_HOME is unset.
 * @returns `{ ref, source }[]`; never includes a credential value.
 */
export async function discoverCredentialRefs(ctx, env = process.env, home = homedir()) {
  let storedRefs = []
  try {
    storedRefs = parseCredentialRefNames(readFileSync(credentialStoreFile(env, home), 'utf8'))
  } catch {
    // No readable local file: environment candidates below still work.
  }
  const envRefs = Object.keys(env)
    .filter((name) => isCredentialEnvName(name) && typeof env[name] === 'string' && env[name].trim().length > 0)
    .sort((left, right) => left.localeCompare(right))
  const all = [...storedRefs, ...envRefs.filter((name) => !storedRefs.includes(name))]
  const credentials = ctx?.get?.('credentials')
  const candidates = await Promise.all(
    all.map(async (ref) => {
      let described
      try {
        described = await credentials?.describe?.(ref)
      } catch {
        described = undefined
      }
      const inEnvironment = typeof env[ref] === 'string' && env[ref].trim().length > 0
      if (described?.configured !== true && !inEnvironment) return undefined
      const source = typeof described?.source === 'string' && described.source.length > 0
        ? described.source
        : inEnvironment
          ? 'env'
          : 'credentials'
      return { ref, source }
    }),
  )
  return candidates.filter(Boolean)
}
