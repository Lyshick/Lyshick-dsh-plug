/**
 * Volcengine Ark (火山方舟) web-search provider for the DeepSeek Harness
 * `ctx.web` capability seam.
 *
 * Ark exposes its official 联网内容插件 (web search plugin) only through the
 * native Responses API, as an OpenAI-style tool:
 *
 *   POST {baseURL}/responses
 *   { model, input, tools: [{ type: 'web_search', max_keyword: N }] }
 *
 * The model runs the searches server-side and returns `web_search_call` items
 * plus `url_citation` annotations carrying title / url / site_name /
 * publish_time / summary. This provider maps those annotations onto the seam's
 * `sources[]` shape and registers under the id `ark-official`.
 *
 * DESIGN NOTE — zero package imports on purpose. Plugin packages under
 * `~/.dsh/profiles/node_modules` resolve `@deepseek-ai/*` through junctions
 * that pnpm created against the *installing* runtime path; after the desktop
 * app moves, those junctions dangle and any such import fails at load time.
 * Depending only on Node built-ins keeps this provider loadable regardless.
 * The wheel-reinvention below (a coded Error, a ref normalizer) is the price.
 *
 * @module dsh-web-search-ark
 */
import { appendFileSync, readdirSync, existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { effectiveSettings, registerRoutes } from './lib/routes.js'
import { discoverCredentialRefs } from './lib/credentials.js'

/** Stable provider id this plugin registers under. */
export const SEARCH_PROVIDER_ID = 'ark-official'

/** Cordis plugin name used by loader diagnostics. */
export const name = 'web-search-ark'

/** The web seam this provider registers into. */
export const inject = ['web']

/**
 * Audit file (JSONL under ~/.dsh) recording each search attempt.
 *
 * `DSH_WEB_SEARCH_ARK_AUDIT_FILE` overrides the path (self-test isolation).
 *
 * Deliberately NOT a session event: `Session.append(type, data, opts)` ignores
 * any `ignorable` option (its opts only carry `surfaceOp` / `sourceEventSeqs`),
 * so a custom type lands in the log unmarked — and a harness build that does
 * not know the type then refuses the whole session unless the event carries
 * the envelope `ignorable: true` marker. The official escape hatch
 * (`appendPluginRecord`, `plugin:`-prefixed types) is not reachable without
 * importing `@deepseek-ai/dsh-session`, which this package avoids by design.
 */
const AUDIT_FILE = process.env.DSH_WEB_SEARCH_ARK_AUDIT_FILE ?? join(homedir(), '.dsh', 'web-search-ark.audit.jsonl')

/**
 * Backend presets for the OpenAI-style Responses `web_search` tool.
 *
 * Ark and Qwen expose the SAME protocol — `POST {base}/responses` with
 * `tools: [{ type: 'web_search' }]`, answering with `web_search_call` items
 * whose `action.sources[]` carry the links. They differ only in the base URL,
 * the model id, the credential names, and whether the request accepts Ark's
 * extra knobs (`max_keyword`, `include`).
 *
 * A preset supplies DEFAULTS only: any field the user configures explicitly
 * (row config or `~/.dsh/web-search-ark.json`) wins over it.
 */
export const PRESETS = {
  ark: {
    label: 'Volcengine Ark',
    baseURL: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    model: 'deepseek-v4-1-flash-261017',
    apiKeyEnvs: ['ARK_API_KEY', 'HUOSHAN_API_KEY', 'ATEST_API_KEY'],
    supportsMaxKeyword: true,
    includeSources: true,
  },
  qwen: {
    // Qwen Token Plan endpoint; verified working with the `token-plan.` host.
    // The public docs show the same host without that prefix.
    label: 'Qwen (Token Plan)',
    baseURL: 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1',
    model: 'deepseek-v4.1-flash-1017',
    apiKeyEnvs: ['QIANWEN_AI_API_KEY', 'DASHSCOPE_API_KEY'],
    // Qwen has no keyword budget and returns `action.sources` unprompted, so
    // neither `max_keyword` nor `include` is sent.
    supportsMaxKeyword: false,
    includeSources: false,
  },
  custom: {
    // Any OpenAI-compatible Responses endpoint: baseURL and model are required.
    label: 'Custom (OpenAI-compatible)',
    baseURL: '',
    model: '',
    apiKeyEnvs: ['ARK_API_KEY', 'HUOSHAN_API_KEY', 'ATEST_API_KEY'],
    supportsMaxKeyword: true,
    includeSources: true,
  },
}

/** Preset used when the config names none (keeps 1.x Ark deployments working). */
export const DEFAULT_PRESET = 'ark'

/** Default upper bound on keyword searches per round (Ark allows 1-50). */
const DEFAULT_MAX_KEYWORD = 5

/** Default per-search timeout in milliseconds. */
const DEFAULT_TIMEOUT_MS = 120_000

/** Default number of sources whose title is enriched (opt-in feature). */
const DEFAULT_ENRICH_LIMIT = 5

/** Upper byte budget when reading a page <head> just to find <title>. */
const ENRICH_MAX_BYTES = 64 * 1024

/** Per-page timeout for the title enrichment fetch. */
const ENRICH_TIMEOUT_MS = 6_000

/** Attribution header sent on every request. */
const USER_AGENT = 'dsh-web-search-ark/1.5.0'

/**
 * Error carrying the seam's machine-routable `code`. `@deepseek-ai/dsh-web`'s
 * `WebError` is a `HarnessError` whose only contract the seam consumes is
 * `(message, code)`; reproducing that shape avoids importing the package.
 */
class ArkSearchError extends Error {
  constructor(message, code, options) {
    super(message)
    this.name = 'WebError'
    this.code = code
    if (options?.cause !== undefined) this.cause = options.cause
  }
}

/** Read one config field from either a reactive row config or a plain object. */
function read(config, key) {
  const value = config?.[key]
  return typeof value?.get === 'function' ? value.get() : value
}

/** Normalize a credential reference (an env-var name) to its canonical form. */
function credentialRef(value) {
  return String(value ?? '').trim()
}

/** Normalize a string ("A,B") or array credential reference into a list. */
function credentialRefs(value, fallback) {
  const list = Array.isArray(value) ? value : String(value ?? '').split(',')
  const refs = list.map(credentialRef).filter((ref) => ref.length > 0)
  return refs.length > 0 ? refs : [...(fallback ?? PRESETS[DEFAULT_PRESET].apiKeyEnvs)]
}

/** Resolve a preset id to a known preset, falling back to the default. */
export function resolvePreset(value) {
  const id = String(value ?? '').trim().toLowerCase()
  return Object.prototype.hasOwnProperty.call(PRESETS, id) ? id : DEFAULT_PRESET
}

/** Strip trailing slashes so a base URL can be joined with a path suffix. */
function trimSlash(value) {
  return String(value ?? '').trim().replace(/\/+$/u, '')
}

/** Whether a string is a usable absolute HTTP(S) URL. */
function isHttpUrl(value) {
  try {
    const url = new URL(String(value))
    return url.protocol === 'http:' || url.protocol === 'https:'
  } catch {
    return false
  }
}

/** Whether a value is a positive integer within Ark's keyword range. */
function isKeywordCount(value) {
  return Number.isInteger(value) && value >= 1 && value <= 50
}

/** Coerce one config section into fully-defaulted options. */
export function normalizeOptions(config) {
  const presetId = resolvePreset(read(config, 'preset'))
  const preset = PRESETS[presetId]
  const maxKeyword = Number(read(config, 'maxKeyword'))
  const timeoutMs = Number(read(config, 'timeoutMs'))
  const enrichRaw = read(config, 'enrichTitles')
  const enrichLimit = Number(read(config, 'enrichTitleLimit'))
  const apiKeyEnvs = credentialRefs(read(config, 'apiKeyEnv'), preset.apiKeyEnvs)
  return {
    preset: presetId,
    supportsMaxKeyword: preset.supportsMaxKeyword,
    includeSources: preset.includeSources,
    apiKey: read(config, 'apiKey'),
    apiKeyEnvs,
    // The settings card edits the comma-separated singular form. Keep it in
    // the normalized snapshot too, otherwise GET /settings hands the card
    // `apiKeyEnvs` (array) and a configured ref such as QWEN_PUBLIC_API_KEY
    // appears blank in the UI.
    apiKeyEnv: apiKeyEnvs.join(', '),
    baseURL: String(read(config, 'baseURL') ?? '').trim() || preset.baseURL,
    model: String(read(config, 'model') ?? '').trim() || preset.model,
    maxKeyword: Number.isInteger(maxKeyword) && maxKeyword >= 1 && maxKeyword <= 50 ? maxKeyword : DEFAULT_MAX_KEYWORD,
    timeoutMs: Number.isInteger(timeoutMs) && timeoutMs >= 1000 ? timeoutMs : DEFAULT_TIMEOUT_MS,
    // Accepts a real boolean from the card or the strings YAML/JSON may carry.
    enrichTitles: enrichRaw === true || String(enrichRaw ?? '').toLowerCase() === 'true',
    enrichTitleLimit:
      Number.isInteger(enrichLimit) && enrichLimit >= 1 && enrichLimit <= 10 ? enrichLimit : DEFAULT_ENRICH_LIMIT,
  }
}

/** Best-effort human label for a link whose backend returned no title. */
function hostnameOf(value) {
  try {
    return new URL(String(value)).hostname || undefined
  } catch {
    return undefined
  }
}

/**
 * Decode a numeric/named HTML entity. Anything unparseable becomes empty so a
 * bad entity never aborts the whole title.
 */
function fromCodePoint(code) {
  try {
    return String.fromCodePoint(code)
  } catch {
    return ''
  }
}

/** Decode the handful of entities that realistically appear inside <title>. */
function decodeEntities(text) {
  return String(text)
    .replace(/&#x([0-9a-f]+);/giu, (_, hex) => fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d+);/gu, (_, dec) => fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&nbsp;/gu, ' ')
    .replace(/&quot;/gu, '"')
    .replace(/&#39;|&apos;/gu, "'")
    .replace(/&lt;/gu, '<')
    .replace(/&gt;/gu, '>')
    // `&amp;` last, so an escaped entity is never decoded twice.
    .replace(/&amp;/gu, '&')
}

/**
 * Decode page bytes using the declared charset (header first, then <meta>).
 *
 * Chinese sites still ship GBK pages, so assuming UTF-8 would produce mojibake
 * titles — worse than the hostname fallback. TextDecoder with an unknown label
 * throws, and we fall back to UTF-8 in that case.
 */
function decodeHtml(bytes, contentType) {
  const head = bytes.subarray(0, 4096).toString('latin1')
  const fromHeader = /charset=["']?([\w-]+)/iu.exec(String(contentType ?? ''))?.[1]
  const fromMeta = /<meta[^>]+charset=["']?([\w-]+)/iu.exec(head)?.[1]
  const label = String(fromHeader ?? fromMeta ?? 'utf-8').toLowerCase()
  try {
    return new TextDecoder(label).decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

/** Read at most `maxBytes` of a response body, stopping early at `</title>`. */
async function readHeadBytes(response, maxBytes, signal) {
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const chunks = []
  let total = 0
  let probe = ''
  try {
    while (total < maxBytes) {
      if (signal?.aborted === true) break
      const { done, value } = await reader.read()
      if (done) break
      chunks.push(value)
      total += value.length
      probe += Buffer.from(value).toString('latin1')
      if (probe.includes('</title>')) break
    }
  } finally {
    try {
      await reader.cancel()
    } catch {
      // Cancelling an already-finished stream is not an error worth surfacing.
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)))
}

/** Fetch one page and extract a cleaned <title>; any failure yields undefined. */
async function fetchPageTitle(url, signal) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(new Error('title fetch timed out')), ENRICH_TIMEOUT_MS)
  const onAbort = () => controller.abort(signal?.reason)
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.8', 'user-agent': USER_AGENT },
      signal: controller.signal,
    })
    if (!response.ok) return undefined
    const contentType = response.headers.get('content-type') ?? ''
    if (!/text\/html|application\/xhtml\+xml/iu.test(contentType)) return undefined
    const bytes = await readHeadBytes(response, ENRICH_MAX_BYTES, controller.signal)
    if (bytes.length === 0) return undefined
    const html = decodeHtml(bytes, contentType)
    const match = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html)
    if (!match) return undefined
    const title = decodeEntities(match[1]).replace(/\s+/gu, ' ').trim()
    // A title made only of replacement characters means the charset was wrong.
    return title.length > 0 && !/^[\uFFFD\s]+$/u.test(title) ? title : undefined
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Fill in real page titles for the first N sources that only have the hostname
 * fallback (Qwen returns `url` alone). Best-effort by design: a failed or slow
 * page keeps its hostname, and the search itself never fails because of this.
 *
 * @param sources - mapped sources, mutated in place.
 * @param options - normalized options carrying the enrichment settings.
 * @param signal - the caller's abort signal.
 */
async function enrichSourceTitles(sources, options, signal) {
  const limit = Math.min(Number(options.enrichTitleLimit) || 0, sources.length)
  if (limit <= 0 || signal?.aborted === true) return sources
  const targets = []
  for (let index = 0; index < limit; index += 1) {
    const source = sources[index]
    if (source === undefined) continue
    // Only replace the hostname placeholder; never overwrite a real title.
    if (typeof source.title === 'string' && source.title !== hostnameOf(source.url)) continue
    targets.push(source)
  }
  if (targets.length === 0) return sources
  const titles = await Promise.all(targets.map((source) => fetchPageTitle(source.url, signal)))
  targets.forEach((source, index) => {
    const title = titles[index]
    if (typeof title === 'string' && title.length > 0) source.title = title
  })
  return sources
}

/**
 * Build the normalized source list from one Responses payload.
 *
 * Two carriers are read, because the supported backends differ:
 *
 * - `web_search_call.action.sources[]` — the primary carrier. Ark returns it
 *   (asked for via `include`), Qwen returns it unconditionally. Ark fills
 *   title / site_name / summary / publish_time; Qwen fills `url` only.
 * - `output_text.annotations[]` with `type: 'url_citation'` — Ark's richer
 *   carrier, which also holds `summary` (the long excerpt Ark recommends for
 *   LLM consumption). Qwen's Responses API emits no citations at all.
 *
 * Both are deduplicated by URL. When a backend supplies neither title nor site
 * name, the URL hostname is used so the tool result is not a bare link list.
 *
 * @param payload - parsed Responses body.
 * @returns deduplicated sources in first-seen order.
 */
export function mapArkResponse(payload) {
  const sources = []
  const seen = new Set()

  const push = (url, title, snippet, publishedAt, siteName) => {
    if (typeof url !== 'string' || !/^https?:\/\//iu.test(url)) return
    if (seen.has(url)) return
    seen.add(url)
    const heading =
      typeof title === 'string' && title.length > 0
        ? title
        : typeof siteName === 'string' && siteName.length > 0
          ? siteName
          : hostnameOf(url)
    // Ark emits the epoch as its "no date" placeholder; surfacing 1970 would
    // rank stale pages as fresh in the tool result.
    const dated =
      typeof publishedAt === 'string' && publishedAt.length > 0 && !publishedAt.startsWith('1970-01-01')
        ? publishedAt
        : undefined
    sources.push({
      url,
      ...(heading !== undefined ? { title: heading } : {}),
      ...(typeof snippet === 'string' && snippet.length > 0 ? { snippet } : {}),
      ...(dated !== undefined ? { publishedAt: dated } : {}),
    })
  }

  for (const item of payload?.output ?? []) {
    if (item?.type === 'message') {
      for (const block of item.content ?? []) {
        if (block?.type !== 'output_text') continue
        for (const annotation of block.annotations ?? []) {
          if (annotation?.type != null && annotation.type !== 'url_citation') continue
          push(
            annotation.url,
            annotation.title,
            annotation.summary,
            annotation.publish_time ?? annotation.published_at,
            annotation.site_name,
          )
        }
      }
      continue
    }
    if (item?.type === 'web_search_call') {
      for (const source of item.action?.sources ?? []) {
        push(
          source?.url,
          source?.title,
          source?.summary ?? source?.snippet,
          source?.publish_time ?? source?.published_at,
          source?.site_name,
        )
      }
    }
  }

  if (sources.length === 0) {
    throw new ArkSearchError(
      'The search backend returned no citations. Confirm its web_search tool is enabled for this account and that the configured model supports it (Ark: 联网内容插件; Qwen: Responses web_search tool).',
      'WEB_PROVIDER_ERROR',
    )
  }
  return { sources, truncated: false }
}

/**
 * Resolve the Ark API key from the literal, the credentials service, or the
 * launching environment. Each candidate reference is checked against both
 * sources in turn so a mixed setup (one ref stored, another exported) works.
 */
async function resolveApiKey(ctx, options) {
  if (typeof options.apiKey === 'string' && options.apiKey.trim().length > 0) return options.apiKey.trim()
  // Defensively normalize: callers may hand over a raw config snapshot whose
  // `apiKeyEnvs` was never run through `normalizeOptions`.
  const refs =
    Array.isArray(options.apiKeyEnvs) && options.apiKeyEnvs.length > 0
      ? options.apiKeyEnvs.map(credentialRef).filter((ref) => ref.length > 0)
      : credentialRefs(options.apiKeyEnv)
  for (const ref of refs.length > 0 ? refs : DEFAULT_API_KEY_ENVS) {
    let stored
    try {
      stored = await ctx.get('credentials')?.resolve(ref)
    } catch {
      stored = undefined
    }
    if (typeof stored?.value === 'string' && stored.value.trim().length > 0) return stored.value.trim()
    const ambient = process.env[ref]
    if (typeof ambient === 'string' && ambient.trim().length > 0) return ambient.trim()
  }
  throw new ArkSearchError(
    `Web search has no API key. Tried credential refs [${refs.join(', ')}] against the credentials service and the launching environment. ` +
      `Each apiKeyEnv entry must be a credential reference name (for example QWEN_PUBLIC_API_KEY), not a model-provider id (for example qwen-public). ` +
      `Store one in ~/.dsh/.credentials.yaml (under refs:), export it in the launching environment, or set a literal "apiKey" / a comma-separated "apiKeyEnv" in the web-search-ark config.`,
    'WEB_PROVIDER_CREDENTIAL_MISSING',
  )
}

/** The Responses-API web-search provider (Ark / Qwen / any compatible backend). */
export class ArkSearchProvider {
  id = SEARCH_PROVIDER_ID

  /**
   * @param ctx - plugin context supplying `credentials` and `agents`.
   * @param getConfig - thunk returning the options for the NEXT operation, so a
   *   config change never mixes two snapshots inside one search.
   */
  constructor(ctx, getConfig) {
    this.ctx = ctx
    this.getConfig = getConfig
  }

  available() {
    const options = this.getConfig()
    // `maxKeyword` only matters for backends that accept it (Ark); Qwen has no
    // keyword budget, so validating it there would report a false unavailability.
    const keywordOk = !options.supportsMaxKeyword || isKeywordCount(options.maxKeyword)
    return isHttpUrl(options.baseURL) && keywordOk
  }

  /**
   * Run one search. Every attempt — success or failure — appends exactly one
   * audit line written in `finally`, so "no audit line ⇒ the provider was not
   * selected" is a reliable diagnostic and credential failures leave a trace.
   */
  async search(request, signal) {
    const options = this.getConfig()
    const startedAt = Date.now()
    const endpoint = `${trimSlash(options.baseURL)}/responses`
    let outcome = { ok: false, code: 'WEB_PROVIDER_ERROR' }
    try {
      const result = await this.#run(endpoint, options, request, signal, outcome)
      return result
    } catch (error) {
      if (typeof error?.code === 'string' && error.code.length > 0) {
        outcome = { ok: false, code: error.code }
      }
      throw error
    } finally {
      this.record(endpoint, options, outcome, startedAt)
    }
  }

  /** The actual search body; mutates `outcome` on the paths that reach it. */
  async #run(endpoint, options, request, signal, outcome) {
    if (!isHttpUrl(options.baseURL)) {
      outcome.code = 'WEB_PROVIDER_CONFIGURED_UNAVAILABLE'
      throw new ArkSearchError(
        `Web search baseURL ${JSON.stringify(options.baseURL)} is not an absolute HTTP(S) URL`,
        'WEB_PROVIDER_CONFIGURED_UNAVAILABLE',
      )
    }
    const apiKey = await resolveApiKey(this.ctx, options)
    if (signal?.aborted === true) throw new ArkSearchError('Web search aborted', 'WEB_ABORTED')

    // Request shape follows the preset: `max_keyword` and `include` are Ark
    // knobs. Qwen answers with `action.sources` unprompted and has no keyword
    // budget, so sending either would be ignored at best and rejected at worst.
    const tool = { type: 'web_search' }
    if (options.supportsMaxKeyword) tool.max_keyword = options.maxKeyword
    const body = {
      model: options.model,
      input: `Search the web for: ${request.query}`,
      tools: [tool],
    }
    if (options.includeSources) body.include = ['web_search_call.action.sources']

    const controller = new AbortController()
    const timeout = setTimeout(() => {
      controller.abort(new Error(`Web search timed out after ${options.timeoutMs}ms`))
    }, options.timeoutMs)
    const onAbort = () => controller.abort(signal?.reason)
    signal?.addEventListener('abort', onAbort, { once: true })

    let response
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${apiKey}`,
          'user-agent': USER_AGENT,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      })
    } catch (error) {
      if (signal?.aborted === true) throw new ArkSearchError('Web search aborted', 'WEB_ABORTED', { cause: error })
      throw new ArkSearchError(
        `Web search request to ${JSON.stringify(endpoint)} failed: ${String(error)}`,
        'WEB_PROVIDER_ERROR',
        { cause: error },
      )
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', onAbort)
    }

    if (!response.ok) {
      let detail = ''
      try {
        const parsed = await response.json()
        detail = parsed?.error?.message ?? parsed?.error ?? parsed?.message ?? ''
      } catch {
        // A non-JSON error body is still reported by the status below.
      }
      throw new ArkSearchError(
        `Web search endpoint ${JSON.stringify(endpoint)} returned HTTP ${response.status}${typeof detail === 'string' && detail.length > 0 ? `: ${detail}` : ''}. Check that "${options.model}" exists on this endpoint and that the API key can reach the Responses API.`,
        'WEB_PROVIDER_ERROR',
      )
    }

    let payload
    try {
      payload = await response.json()
    } catch (error) {
      throw new ArkSearchError('Web search returned an unprocessable response body', 'WEB_PROVIDER_ERROR', {
        cause: error,
      })
    }
    const result = mapArkResponse(payload)
    if (options.enrichTitles) {
      await enrichSourceTitles(result.sources, options, signal)
    }
    outcome.ok = true
    outcome.code = 'OK'
    outcome.sources = result.sources.length
    return result
  }

  /** Append one audit line per attempt; a logging failure must never fail the search. */
  record(endpoint, options, outcome, startedAt) {
    try {
      const line = JSON.stringify({
        time: Date.now(),
        endpoint,
        model: options.model,
        maxKeyword: options.maxKeyword,
        ok: outcome.ok,
        code: outcome.code,
        ...(typeof outcome.sources === 'number' ? { sources: outcome.sources } : {}),
        elapsedMs: Date.now() - startedAt,
      })
      appendFileSync(AUDIT_FILE, `${line}\n`, { encoding: 'utf8' })
    } catch {
      // Audit-only: never block a search on the audit file.
    }
  }
}

/** Read the deployment row config into a plain object. */
function readRowConfig(config) {
  return {
    preset: read(config, 'preset'),
    apiKey: read(config, 'apiKey'),
    apiKeyEnv: read(config, 'apiKeyEnv'),
    baseURL: read(config, 'baseURL'),
    model: read(config, 'model'),
    maxKeyword: read(config, 'maxKeyword'),
    timeoutMs: read(config, 'timeoutMs'),
    enrichTitles: read(config, 'enrichTitles'),
    enrichTitleLimit: read(config, 'enrichTitleLimit'),
  }
}

/**
 * Defensively read the web seam's current search-provider selection.
 *
 * `@deepseek-ai/dsh-web` (0.2.x) ships no observation API, but the service
 * instance keeps the selection state as plain public fields: `config.
 * searchProvider` (reactive), `searchProviderEnv`, and the `searchProviders`
 * registry Map. This reads them duck-typed and returns `null`s on any shape
 * change, so a future harness rename degrades to "unknown", never to a crash.
 */
export function readSeamSelection(seam) {
  try {
    const configured = seam?.config?.searchProvider
    const configuredId = typeof configured?.get === 'function' ? configured.get() : undefined
    const envId = typeof seam?.searchProviderEnv === 'string' && seam.searchProviderEnv.length > 0 ? seam.searchProviderEnv : undefined
    const registeredIds = seam?.searchProviders instanceof Map ? [...seam.searchProviders.keys()] : null
    return { configuredId: configuredId ?? envId ?? null, registeredIds }
  } catch {
    return { configuredId: null, registeredIds: null }
  }
}

/**
 * Whether `ark-official` is (or will be) the provider the seam resolves for a
 * search. `null` means unknowable: the id is unset and other providers are (or
 * may be) registered, so auto-selection depends on their runtime availability.
 */
export function computeSelected(configuredId, registeredIds, selfAvailable) {
  if (typeof configuredId === 'string' && configuredId.length > 0) return configuredId === SEARCH_PROVIDER_ID
  if (registeredIds === null || !selfAvailable) return registeredIds !== null ? false : null
  return registeredIds.length === 1 ? true : null
}

/**
 * Locate profile `cordis.patch.yml` candidates so the activation snippet can
 * name an exact file. A read-only or unusual home simply yields an empty list.
 */
export function findProfilePatchFiles(home = homedir()) {
  const profilesDir = join(home, '.dsh', 'profiles')
  try {
    return readdirSync(profilesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(profilesDir, entry.name, 'cordis.patch.yml'))
      .filter((path) => existsSync(path))
  } catch {
    return []
  }
}

/**
 * Register the Responses-API search provider with `ctx.web`, plus the
 * Plugins-card HTTP surface. Options are re-resolved on every search so saving
 * from the card takes effect immediately (no Host restart).
 *
 * Also logs a loud warning when the seam's selection does not (yet) point at
 * this provider: mounting is not activation, and 1.1.0 kept that invisible.
 */
export function apply(ctx, config) {
  const getOptions = () => normalizeOptions(effectiveSettings(readRowConfig(config)))
  const provider = new ArkSearchProvider(ctx, getOptions)
  ctx.web.registerSearchProvider(provider)

  const warn = (message) => {
    try {
      ctx.logger?.warn?.(message)
    } catch {
      // A missing logger must not break registration.
    }
  }
  const preset = PRESETS[resolvePreset(read(config, 'preset'))]
  const { configuredId, registeredIds } = readSeamSelection(ctx.web)
  if (configuredId === null) {
    warn(
      `dsh-web-search-ark mounted but web.searchProvider is unset — searches use ${preset.label} only if it is the single usable provider. Add "config: { searchProvider: ark-official }" to the web row to activate.`,
    )
  } else if (configuredId !== SEARCH_PROVIDER_ID) {
    warn(
      `dsh-web-search-ark mounted but web.searchProvider is "${configuredId}" — searches will NOT use ${preset.label} until selected. See the plugin README ("激活").`,
    )
  } else if (registeredIds !== null && !provider.available()) {
    warn(
      `web.searchProvider selects ${SEARCH_PROVIDER_ID} but the provider is currently unavailable — check the credentials or baseURL config for preset "${getOptions().preset}".`,
    )
  }

  const checkKey = async () => {
    try {
      await resolveApiKey(ctx, getOptions())
      return { ok: true }
    } catch (error) {
      return { ok: false, reason: String(error?.message ?? error) }
    }
  }
  const getStatus = () => {
    const options = getOptions()
    const selection = readSeamSelection(ctx.web)
    return {
      mounted: true,
      providerId: SEARCH_PROVIDER_ID,
      preset: options.preset,
      presetLabel: PRESETS[options.preset].label,
      baseURL: options.baseURL,
      model: options.model,
      presets: Object.entries(PRESETS).map(([id, entry]) => ({
        id,
        label: entry.label,
        baseURL: entry.baseURL,
        model: entry.model,
        apiKeyEnvs: entry.apiKeyEnvs,
        supportsMaxKeyword: entry.supportsMaxKeyword,
      })),
      configuredSearchProvider: selection.configuredId,
      registeredSearchProviders: selection.registeredIds,
      selected: computeSelected(selection.configuredId, selection.registeredIds, provider.available()),
      available: provider.available(),
      patchFiles: findProfilePatchFiles(),
    }
  }
  registerRoutes(ctx, {
    getConfig: getOptions,
    checkKey,
    getStatus,
    listCredentials: () => discoverCredentialRefs(ctx),
    probe: (query) => provider.search({ query, maxResults: 3 }),
  })
}
