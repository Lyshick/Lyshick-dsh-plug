import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const LOG = process.env.TEMP + '\\ark_selftest.log'
writeFileSync(LOG, '')
const log = (label, value) => {
  appendFileSync(LOG, `${label}: ${typeof value === 'string' ? value : JSON.stringify(value)}\n`)
}

let failures = 0
/** Assert-like check: logs PASS/FAIL and counts failures. */
function check(label, condition, detail) {
  if (condition) {
    log(`PASS ${label}`, detail ?? 'ok')
  } else {
    failures++
    log(`FAIL ${label}`, detail ?? 'mismatch')
  }
}

// Isolate the audit file before importing the module (it reads the env at load).
const AUDIT_TMP = join(process.env.TEMP, `ark_selftest_audit_${process.pid}.jsonl`)
rmSync(AUDIT_TMP, { force: true })
process.env.DSH_WEB_SEARCH_ARK_AUDIT_FILE = AUDIT_TMP

try {
  const mod = await import('./index.js')
  log('exports', Object.keys(mod))

  // ---- credentialRefs / default chain (P1-2) -------------------------------
  check('default chain', mod.ArkSearchProvider !== undefined)
  const baseCfg = {
    baseURL: 'https://ark.cn-beijing.volces.com/api/plan/v3',
    model: 'deepseek-v4-1-flash-261017',
    maxKeyword: 5,
    timeoutMs: 120000,
  }

  // Case 1: no refs configured → default chain, second candidate resolves.
  const credentials1 = { resolve: async (ref) => (ref === 'HUOSHAN_API_KEY' ? { value: 'k-huoshan' } : undefined) }
  const ctx1 = { get: () => credentials1 }

  // resolveApiKey is module-private, so exercise it through search(): a found
  // key lets the flow continue past credentials and fail later at the abort
  // check (fetch never runs); a missing key throws CREDENTIAL_MISSING.
  async function keyOf(cfg, ctx) {
    const provider = new mod.ArkSearchProvider(ctx, () => cfg)
    const controller = new AbortController()
    controller.abort()
    try {
      await provider.search({ query: 'x' }, controller.signal)
      return 'resolved'
    } catch (error) {
      return error
    }
  }

  const hit2 = await keyOf(baseCfg, ctx1)
  check('second candidate resolves (aborts past credentials)', hit2 === 'resolved' || hit2?.code !== 'WEB_PROVIDER_CREDENTIAL_MISSING', String(hit2?.code ?? hit2))

  // Case 2: nothing resolves → error lists all attempted candidates.
  const ctxEmpty = { get: () => ({ resolve: async () => undefined }) }
  const miss = await keyOf(baseCfg, ctxEmpty)
  check('missing code', miss?.code === 'WEB_PROVIDER_CREDENTIAL_MISSING', String(miss?.code ?? miss))
  check('missing message lists default chain', typeof miss?.message === 'string' && miss.message.includes('ARK_API_KEY') && miss.message.includes('HUOSHAN_API_KEY') && miss.message.includes('ATEST_API_KEY'), miss?.message)
  check('missing message explains ref vs provider id', typeof miss?.message === 'string' && miss.message.includes('not a model-provider id'), miss?.message)

  // Case 3: custom comma-separated chain.
  const ctxCustom = { get: () => ({ resolve: async (ref) => (ref === 'MY_KEY' ? { value: 'k-my' } : undefined) }) }
  const hitCustom = await keyOf({ ...baseCfg, apiKeyEnv: 'OTHER_KEY, MY_KEY' }, ctxCustom)
  check('custom comma chain resolves', hitCustom === 'resolved' || hitCustom?.code !== 'WEB_PROVIDER_CREDENTIAL_MISSING', String(hitCustom?.code ?? hitCustom))

  // Case 4: literal apiKey wins over the chain.
  const ctxLiteral = { get: () => ({ resolve: async () => undefined }) }
  const hitLiteral = await keyOf({ ...baseCfg, apiKey: 'k-literal' }, ctxLiteral)
  check('literal key resolves', hitLiteral === 'resolved' || hitLiteral?.code !== 'WEB_PROVIDER_CREDENTIAL_MISSING', String(hitLiteral?.code ?? hitLiteral))

  // ---- audit covers failure paths (P1-3) ------------------------------------
  const lines = readFileSync(AUDIT_TMP, 'utf8').trim().split('\n')
  check('audit lines == attempts', lines.length === 4, String(lines.length))
  const missLine = JSON.parse(lines[1])
  check('audit records credential failure', missLine.ok === false && missLine.code === 'WEB_PROVIDER_CREDENTIAL_MISSING', missLine)

  // ---- selection duck-read & computation (P0-1) -----------------------------
  const reactive = (value) => ({ get: () => value })
  const seamArk = { config: { searchProvider: reactive('ark-official') }, searchProviderEnv: undefined, searchProviders: new Map([['ark-official', {}]]) }
  const selectionArk = mod.readSeamSelection(seamArk)
  check('selection reads configured id', selectionArk.configuredId === 'ark-official', selectionArk)
  check('selected when configured', mod.computeSelected('ark-official', ['ark-official'], true) === true)

  const seamOther = { config: { searchProvider: reactive('deepseek-official') }, searchProviders: new Map([['deepseek-official', {}]]) }
  check('not selected when another id', mod.computeSelected('deepseek-official', ['deepseek-official'], true) === false)
  const selOther = mod.readSeamSelection(seamOther)
  check('selection reads other id', selOther.configuredId === 'deepseek-official', selOther)

  const seamUnset = { config: { searchProvider: reactive(undefined) }, searchProviders: new Map([['ark-official', {}], ['deepseek-official', {}]]) }
  check('unset + multiple providers → unknown', mod.computeSelected(null, ['ark-official', 'deepseek-official'], true) === null)
  check('unset + single provider → selected', mod.computeSelected(null, ['ark-official'], true) === true)
  check('unset + unknown registry → unknown', mod.computeSelected(null, null, true) === null)
  const selUnset = mod.readSeamSelection(seamUnset)
  check('selection reads unset + registry', selUnset.configuredId === null && selUnset.registeredIds.length === 2, selUnset)

  const selWeird = mod.readSeamSelection({ config: {} })
  check('weird seam degrades to nulls', selWeird.configuredId === null && selWeird.registeredIds === null, selWeird)

  // ---- profile patch discovery (P0-1) ---------------------------------------
  const patchFiles = mod.findProfilePatchFiles(homedir())
  log('profile patch files', patchFiles)

  // ---- preset resolution & defaults (v1.3.0) --------------------------------
  check('presets exported', mod.PRESETS !== undefined && mod.PRESETS.qwen !== undefined)
  check('default preset ark', mod.DEFAULT_PRESET === 'ark')
  check('resolvePreset qwen', mod.resolvePreset('QWEN') === 'qwen')
  check('resolvePreset unknown falls back', mod.resolvePreset('nope') === 'ark')
  check('resolvePreset prototype-safe', mod.resolvePreset('toString') === 'ark')
  check('qwen preset base', mod.PRESETS.qwen.baseURL.includes('qianwenaiapi.com'))
  check('qwen preset no max_keyword', mod.PRESETS.qwen.supportsMaxKeyword === false)
  check('qwen preset no include', mod.PRESETS.qwen.includeSources === false)
  check('ark preset keeps knobs', mod.PRESETS.ark.supportsMaxKeyword === true && mod.PRESETS.ark.includeSources === true)

  // A qwen-configured provider must be available even though maxKeyword is unset.
  const qwenProvider = new mod.ArkSearchProvider({ get: () => undefined }, () => ({
    preset: 'qwen',
    supportsMaxKeyword: false,
    includeSources: false,
    apiKey: 'x',
    apiKeyEnvs: ['QIANWEN_AI_API_KEY'],
    baseURL: mod.PRESETS.qwen.baseURL,
    model: mod.PRESETS.qwen.model,
    maxKeyword: 5,
    timeoutMs: 120000,
  }))
  check('qwen provider available', qwenProvider.available() === true)

  // Same base URL with an out-of-range keyword on an Ark-configured provider.
  const badArk = new mod.ArkSearchProvider({ get: () => undefined }, () => ({
    preset: 'ark',
    supportsMaxKeyword: true,
    apiKey: 'x',
    apiKeyEnvs: ['ARK_API_KEY'],
    baseURL: mod.PRESETS.ark.baseURL,
    model: mod.PRESETS.ark.model,
    maxKeyword: 999,
    timeoutMs: 120000,
  }))
  check('ark provider rejects bad keyword', badArk.available() === false)

  // ---- qwen-shaped payload mapping (no titles, no annotations) --------------
  const qwenPayload = {
    output: [
      { type: 'reasoning' },
      {
        type: 'web_search_call',
        action: {
          query: '杭州今天天气',
          type: 'search',
          sources: [
            { type: 'url', url: 'https://www.weather.com.cn/weather/101210101.shtml' },
            { type: 'url', url: 'https://www.weather.com.cn/weather/101210101.shtml' },
            { type: 'url', url: 'https://aqicn.org/city/hangzhou/cn/' },
          ],
        },
      },
      { type: 'message', content: [{ type: 'output_text', annotations: [], text: 'ok' }] },
    ],
    tool_usage: { web_search: { num_requests: 1 } },
  }
  const qwenResult = mod.mapArkResponse(qwenPayload)
  check('qwen sources deduped', qwenResult.sources.length === 2, qwenResult.sources)
  check('qwen sources carry hostname fallback title', qwenResult.sources[0].title === 'www.weather.com.cn', qwenResult.sources[0])
  check('qwen sources keep url', qwenResult.sources[0].url.startsWith('https://www.weather.com.cn/'), qwenResult.sources[0].url)

  // ---- settings normalization: booleans must not stringify (v1.4.0) --------
  const routes = await import('./lib/routes.js')
  const credentialRoutes = await import('./lib/credentials.js')
  const pickedTrue = routes.pickSettings({ enrichTitles: true, enrichTitleLimit: 7 })
  check('pickSettings keeps boolean true', pickedTrue.enrichTitles === true, pickedTrue)
  check('pickSettings keeps limit numeric', pickedTrue.enrichTitleLimit === 7, pickedTrue.enrichTitleLimit)
  const pickedFalse = routes.pickSettings({ enrichTitles: false })
  check('pickSettings keeps boolean false (not "false")', pickedFalse.enrichTitles === false, pickedFalse.enrichTitles)
  const pickedString = routes.pickSettings({ enrichTitles: 'true' })
  check('pickSettings coerces "true" string', pickedString.enrichTitles === true, pickedString.enrichTitles)
  const pickedJunk = routes.pickSettings({ enrichTitles: 'maybe', enrichTitleLimit: 0 })
  check('pickSettings drops junk', pickedJunk.enrichTitles === undefined && pickedJunk.enrichTitleLimit === undefined, pickedJunk)
  check('EDITABLE_FIELDS covers enrich', routes.EDITABLE_FIELDS.includes('enrichTitles') && routes.EDITABLE_FIELDS.includes('enrichTitleLimit'))

  // ---- credential-ref round trip: display an override, change it, clear it (v1.4.1) ----
  // Keep the test hermetic: settingsFile() resolves ~/.dsh from USERPROFILE.
  const previousProfile = process.env.USERPROFILE
  const testHome = join(process.env.TEMP, `ark_selftest_home_${process.pid}`)
  try {
    rmSync(testHome, { recursive: true, force: true })
    mkdirSync(join(testHome, '.dsh'), { recursive: true })
    process.env.USERPROFILE = testHome
    routes.writeFileConfig({ preset: 'qwen', apiKeyEnv: 'qwen-public' })
    check('settings file keeps explicit ref', routes.readFileConfig().apiKeyEnv === 'qwen-public', routes.readFileConfig())
    const shown = mod.normalizeOptions(routes.effectiveSettings({}))
    check('card receives explicit apiKeyEnv', shown.apiKeyEnv === 'qwen-public', shown.apiKeyEnv)
    routes.writeFileConfig({ apiKeyEnv: 'QWEN_PUBLIC_API_KEY' })
    check('card can replace explicit ref', routes.readFileConfig().apiKeyEnv === 'QWEN_PUBLIC_API_KEY', routes.readFileConfig())
    routes.writeFileConfig({ apiKeyEnv: '' })
    check('clearing ref removes the file override', !Object.prototype.hasOwnProperty.call(routes.readFileConfig(), 'apiKeyEnv'), routes.readFileConfig())
    const fallback = mod.normalizeOptions(routes.effectiveSettings({ preset: 'qwen' }))
    check('cleared ref uses qwen default chain', fallback.apiKeyEnv === 'QIANWEN_AI_API_KEY, DASHSCOPE_API_KEY' && fallback.apiKeyEnvs.length === 2, fallback)
  } finally {
    if (previousProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = previousProfile
    rmSync(testHome, { recursive: true, force: true })
  }

  // ---- local credential discovery: names only, never values (v1.5.0) ------
  const credentialSample = [
    '\uFEFFversion: 1',
    '',
    'refs:',
    '  DEEPSEEK_API_KEY: sk-test-not-a-real-key',
    '  QWEN_PUBLIC_API_KEY: |',
    '    multiline fake value',
    '    NESTED_KEY: this is scalar content, not a ref',
    '  THIRD_KEY: "abc:def"',
    '',
    'records:',
    '  llm-pi-ai/qwen-public:',
    '    kind: api-key',
    '    payload:',
    '      RECORD_KEY: not a reference either',
  ].join('\r\n')
  const parsedRefs = credentialRoutes.parseCredentialRefNames(credentialSample)
  check(
    'refs parser returns only refs mapping keys',
    JSON.stringify(parsedRefs) === JSON.stringify(['DEEPSEEK_API_KEY', 'QWEN_PUBLIC_API_KEY', 'THIRD_KEY']),
    parsedRefs,
  )
  check(
    'refs parser never returns secret values',
    !JSON.stringify(parsedRefs).includes('sk-test') && parsedRefs.every((name) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name)),
    parsedRefs,
  )
  check(
    'env candidate filter accepts credential names',
    credentialRoutes.isCredentialEnvName('QWEN_PUBLIC_API_KEY') &&
      credentialRoutes.isCredentialEnvName('GITHUB_TOKEN') &&
      credentialRoutes.isCredentialEnvName('AWS_SECRET_ACCESS_KEY'),
  )
  check(
    'env candidate filter rejects unrelated names',
    !credentialRoutes.isCredentialEnvName('PATH') &&
      !credentialRoutes.isCredentialEnvName('SSH_AUTH_SOCK') &&
      !credentialRoutes.isCredentialEnvName('qwen-public'),
  )
  const credentialHome = join(process.env.TEMP, `ark_selftest_creds_${process.pid}`)
  try {
    rmSync(credentialHome, { recursive: true, force: true })
    mkdirSync(join(credentialHome, '.dsh'), { recursive: true })
    const credentialFile = join(credentialHome, '.dsh', '.credentials.yaml')
    writeFileSync(credentialFile, credentialSample, 'utf8')
    check(
      'credential store respects DSH_HOME',
      credentialRoutes.credentialStoreFile({ DSH_HOME: join(credentialHome, '.dsh') }, credentialHome) === credentialFile,
      credentialRoutes.credentialStoreFile({ DSH_HOME: join(credentialHome, '.dsh') }, credentialHome),
    )
    const configured = new Set(['DEEPSEEK_API_KEY', 'QWEN_PUBLIC_API_KEY'])
    const discoveryCtx = {
      get(name) {
        if (name !== 'credentials') return undefined
        return {
          describe: async (ref) => configured.has(ref)
            ? { configured: true, source: 'file', writable: true }
            : { configured: false, writable: true },
        }
      },
    }
    const discoveryEnv = {
      DSH_HOME: join(credentialHome, '.dsh'),
      QWEN_PUBLIC_API_KEY: 'fake-env-value-do-not-emit',
      GITHUB_TOKEN: 'fake-env-token-do-not-emit',
      EMPTY_API_KEY: '',
      PATH: '/usr/bin',
      SSH_AUTH_SOCK: '/tmp/not-a-key',
    }
    const discovered = await credentialRoutes.discoverCredentialRefs(discoveryCtx, discoveryEnv, credentialHome)
    check(
      'discovery merges stored refs and env candidates without duplicates',
      JSON.stringify(discovered) === JSON.stringify([
        { ref: 'DEEPSEEK_API_KEY', source: 'file' },
        { ref: 'QWEN_PUBLIC_API_KEY', source: 'file' },
        { ref: 'GITHUB_TOKEN', source: 'env' },
      ]),
      discovered,
    )
    check(
      'discovery result carries names and sources only',
      discovered.every((item) => Object.keys(item).sort().join(',') === 'ref,source') &&
        !JSON.stringify(discovered).includes('fake-env') &&
        !JSON.stringify(discovered).includes('sk-test'),
    )
  } finally {
    rmSync(credentialHome, { recursive: true, force: true })
  }

  // ---- response mapping regression ------------------------------------------
  const payload = {
    output: [
      { type: 'reasoning', summary: [] },
      { type: 'web_search_call', action: { query: 'python', type: 'search' }, status: 'completed' },
      {
        type: 'message',
        role: 'assistant',
        content: [
          {
            type: 'output_text',
            text: 'answer',
            annotations: [
              { type: 'url_citation', title: 'Python 3.14', url: 'https://python.org/a', site_name: 'python.org', publish_time: '2026-10-01T00:00:00+08:00', summary: 'long excerpt A' },
              { type: 'url_citation', title: 'Dup', url: 'https://python.org/a', summary: 'duplicate' },
              { type: 'url_citation', title: 'B', url: 'https://example.com/b', summary: 'excerpt B' },
              { type: 'url_citation', title: 'no-url' },
            ],
          },
        ],
      },
    ],
  }
  const result = mod.mapArkResponse(payload)
  check('sources deduped', result.sources.length === 2, result.sources)
  check('truncated flag', result.truncated === false)

  try {
    mod.mapArkResponse({ output: [] })
    check('empty case throws', false, 'no throw')
  } catch (error) {
    check('empty case code', error.code === 'WEB_PROVIDER_ERROR', error.code)
  }

  log('FAILURES', String(failures))
  log('DONE', failures === 0 ? 'ok' : 'with failures')
} catch (error) {
  failures++
  log('FATAL', String(error && error.stack ? error.stack : error))
}
process.exitCode = failures === 0 ? 0 : 1
