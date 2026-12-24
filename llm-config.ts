// Shared, uncached local configuration for the CLI and console. Never send stored rows directly to a client.
import { randomUUID } from 'node:crypto'
import { chmodSync, closeSync, fchmodSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { Failure } from './core.ts'
import { scopeOf, statePath, withScopeLock } from './store.ts'

export const LLM_DEFAULTS = { timeoutMs: 20_000, maxRetries: 1 }

export const LLM_PRESETS = [
  { id: 'custom', name: '自定义 OpenAI 兼容', baseUrl: '', model: '' },
  { id: 'minimax-cn', name: 'MiniMax 中国站', baseUrl: 'https://api.minimaxi.com/v1', model: 'MiniMax-M2.7' },
  { id: 'lm-studio', name: 'LM Studio 本地', baseUrl: 'http://127.0.0.1:1234/v1', model: '' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
]

export type MatcherConfig = {
  baseUrl: string
  apiKey: string
  model: string
  timeoutMs: number
  maxRetries: number
}

export type LlmProvider = MatcherConfig & { id: string; name: string; protocol: 'openai-compatible' }
export type LlmConfig = { version: 1; enabled: boolean; activeId: string | null; providers: LlmProvider[] }

export function maskLlmKey(key: string): string {
  if (!key) return ''
  if (key.length <= 8) return '***'
  return `${key.startsWith('sk-') ? 'sk-' : ''}***${key.slice(-4)}`
}

export function publicLlmConfig(config: LlmConfig) {
  return {
    ...config,
    providers: config.providers.map(({ apiKey, ...provider }) => ({ ...provider, apiKey: maskLlmKey(apiKey), hasKey: apiKey !== '' })),
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Failure('大模型配置格式无效')
  return value as Record<string, unknown>
}

function text(value: unknown, field: string, max: number, allowEmpty = false): string {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim())) {
    throw new Failure(`${field} 必须${allowEmpty ? '' : '非空且'}不超过 ${max} 字符`)
  }
  return value.trim()
}

function integer(value: unknown, field: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
    throw new Failure(`${field} 必须是 ${min}–${max} 之间的整数`)
  }
  return value
}

export function normalizeLlmBaseUrl(value: string): string {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new Failure('Base URL 必须是完整的 HTTP(S) 地址')
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Failure('Base URL 必须是 HTTP(S) 地址，不可包含凭证、查询参数或片段')
  }
  return url.href.replace(/\/+$/, '')
}

function parseProvider(value: unknown, previous?: LlmConfig): LlmProvider {
  const input = object(value)
  const id = text(input.id, 'Provider ID', 80)
  if (!/^[a-z0-9_-]+$/i.test(id)) throw new Failure('Provider ID 只能包含字母、数字、下划线和连字符')
  if (input.protocol !== 'openai-compatible') throw new Failure('仅支持 OpenAI 兼容协议')
  const oldKey = previous?.providers.find((provider) => provider.id === id)?.apiKey ?? ''
  const enteredKey = text(input.apiKey ?? '', 'API Key', 2048, true)
  const apiKey = previous && (!enteredKey || enteredKey === maskLlmKey(oldKey)) ? oldKey : enteredKey
  // Keys go in an HTTP header; reject control characters (including newlines) and invalid bytes.
  if (!/^[\x21-\x7e]*$/.test(apiKey)) throw new Failure('API Key 只能包含可打印的 ASCII 字符，不可包含空格')
  return {
    id,
    name: text(input.name, 'Provider 名称', 100),
    protocol: input.protocol,
    baseUrl: normalizeLlmBaseUrl(text(input.baseUrl, 'Base URL', 2048)),
    apiKey,
    model: text(input.model, 'Model ID', 200),
    timeoutMs: integer(input.timeoutMs ?? LLM_DEFAULTS.timeoutMs, '请求超时（ms）', 1, 120_000),
    maxRetries: integer(input.maxRetries ?? LLM_DEFAULTS.maxRetries, '重试次数', 0, 5),
  }
}

function parseConfig(value: unknown, previous?: LlmConfig): LlmConfig {
  const input = object(value)
  if (input.version !== 1 || typeof input.enabled !== 'boolean' || !Array.isArray(input.providers)) {
    throw new Failure('大模型配置格式无效')
  }
  if (input.providers.length > 20) throw new Failure('最多可保存 20 套 Provider')
  const providers = input.providers.map((provider) => parseProvider(provider, previous))
  const ids = new Set(providers.map((provider) => provider.id))
  if (ids.size !== providers.length) throw new Failure('Provider ID 不可重复')
  const activeId = typeof input.activeId === 'string' && ids.has(input.activeId) ? input.activeId : null
  // Reject invalid selections on save; a stale selection already on disk has no active Provider.
  if (previous) {
    if (input.activeId !== null && activeId === null) throw new Failure('生效 Provider 不存在')
    if (input.enabled && activeId === null) throw new Failure('启用大模型选曲时必须选择生效 Provider')
  }
  return { version: 1, enabled: input.enabled, activeId, providers }
}

export function loadLlmConfig(): LlmConfig {
  try {
    return parseConfig(JSON.parse(readFileSync(statePath('llm.json'), 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, enabled: false, activeId: null, providers: [] }
    throw new Failure('本地大模型配置无法读取或格式损坏，请检查状态目录中的 llm.json')
  }
}

/**
 * 读—改—写 state/llm.json：必须持锁（AGENTS.md 规则 3：全部持久 JSON 状态文件持锁落盘）。
 * 读也在锁内做：两个并发保存若各自基于旧配置合并 Provider，会互相覆盖对方的列表。
 */
export async function saveLlmConfig(input: unknown): Promise<LlmConfig> {
  return withScopeLock(scopeOf(['llm-config']), async () => {
    const config = parseConfig(input, loadLlmConfig())
    const file = statePath('llm.json')
    const dir = dirname(file)
    const temp = `${file}.${randomUUID()}.tmp`
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      if (process.platform !== 'win32') chmodSync(dir, 0o700)
      const fd = openSync(temp, 'wx', 0o600)
      try {
        if (process.platform !== 'win32') fchmodSync(fd, 0o600)
        writeFileSync(fd, `${JSON.stringify(config, null, 2)}\n`, 'utf8')
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(temp, file)
    } catch {
      try { rmSync(temp, { force: true }) } catch { /* preserve the original failure */ }
      throw new Failure('无法保存本地大模型配置，请检查状态目录权限')
    }
    return config
  })
}

/** Validate one unsaved Provider for a probe, reusing its saved key if unchanged. */
export function llmProbeProvider(input: unknown): LlmProvider {
  return parseProvider(input, loadLlmConfig())
}

/** Prefer an enabled local Provider. Treat the environment as a separate, all-or-nothing fallback. */
export function resolveLlmConfig(env: NodeJS.ProcessEnv = process.env): MatcherConfig | null {
  let local: LlmConfig | undefined
  try {
    local = loadLlmConfig()
  } catch (error) {
    if (!(error instanceof Failure)) throw error
    // No usable local Provider; the config API still reports the file error.
  }
  const active = local?.enabled ? local.providers.find(({ id }) => id === local.activeId) : undefined
  if (active) {
    return { baseUrl: active.baseUrl, apiKey: active.apiKey, model: active.model, timeoutMs: active.timeoutMs, maxRetries: active.maxRetries }
  }

  const baseUrl = env.MUSICPILOT_LLM_BASE_URL?.trim()
  const apiKey = env.MUSICPILOT_LLM_API_KEY?.trim()
  const model = env.MUSICPILOT_LLM_MODEL?.trim()
  if (!baseUrl || !apiKey || !model) return null
  const timeoutMs = Number(env.MUSICPILOT_LLM_TIMEOUT_MS || 0)
  const maxRetries = env.MUSICPILOT_LLM_MAX_RETRIES?.trim() ? Number(env.MUSICPILOT_LLM_MAX_RETRIES) : -1
  return {
    baseUrl: normalizeLlmBaseUrl(baseUrl),
    apiKey,
    model,
    timeoutMs: Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : LLM_DEFAULTS.timeoutMs,
    maxRetries: Number.isSafeInteger(maxRetries) && maxRetries >= 0 ? maxRetries : LLM_DEFAULTS.maxRetries,
  }
}
