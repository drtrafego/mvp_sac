import { readFile } from 'node:fs/promises'
import path from 'node:path'

export interface ApplyTagListCliOptions {
  baseUrl: string
  apiKey: string
  company: string
  tag: string
  file: string
  emails: boolean
  createMissing: boolean
  apply: boolean
  source?: string
}

export interface ApplyTagListResponse {
  status: number
  body: unknown
}

type CliEnvironment = {
  SAC_API_BASE_URL?: string
  SAC_BASE_URL?: string
  SAC_API_KEY?: string
  SAC_AGENT_LUANA_KEY?: string
  SAC_AGENT_RENATO_KEY?: string
  SAC_AGENT_BIA_KEY?: string
}

class HelpRequested extends Error {}

function usage(): string {
  return `Uso:
  SAC_API_BASE_URL=https://sac.casaldotrafego.com \\
  SAC_API_KEY='...' \\
  pnpm exec tsx scripts/aplicar-tag-lista.ts \\
    --company <id|slug> \\
    --tag <tag> \\
    --file <caminho.txt> \\
    [--emails] \\
    [--create-missing] \\
    [--source <origem>] \\
    [--apply]

Sem --apply: executa em modo dryRun=true (não grava nada no banco) e imprime as contagens.
Com --apply: executa com dryRun=false e aplica a tag na lista.`
}

function requiredValue(args: Map<string, string>, flag: string): string {
  const value = args.get(flag)?.trim()
  if (!value) throw new Error(`${flag} é obrigatório.`)
  return value
}

export function parseApplyTagListArgs(
  argv: string[],
  env: CliEnvironment | NodeJS.ProcessEnv = process.env,
): ApplyTagListCliOptions {
  const args = new Map<string, string>()
  let emails = false
  let createMissing = false
  let apply = false

  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index]
    if (flag === '--') continue
    if (flag === '--emails') {
      emails = true
      continue
    }
    if (flag === '--create-missing') {
      createMissing = true
      continue
    }
    if (flag === '--apply') {
      apply = true
      continue
    }
    if (flag === '--help' || flag === '-h') throw new HelpRequested(usage())
    if (!flag?.startsWith('--')) throw new Error(`Argumento desconhecido: ${flag ?? ''}`)
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) throw new Error(`${flag} precisa de um valor.`)
    args.set(flag, value)
    index += 1
  }

  const baseUrl = (args.get('--base-url') ?? env.SAC_API_BASE_URL ?? env.SAC_BASE_URL ?? 'https://sac.casaldotrafego.com')
    .trim()
    .replace(/\/$/, '')
  const apiKey = (
    env.SAC_API_KEY
    ?? env.SAC_AGENT_LUANA_KEY
    ?? env.SAC_AGENT_RENATO_KEY
    ?? env.SAC_AGENT_BIA_KEY
    ?? ''
  ).trim()

  if (!baseUrl) throw new Error('SAC_API_BASE_URL não está configurada.')
  if (!apiKey) throw new Error('Defina SAC_API_KEY (ou SAC_AGENT_LUANA_KEY / SAC_AGENT_RENATO_KEY / SAC_AGENT_BIA_KEY).')

  const source = args.get('--source')?.trim() || undefined

  return {
    baseUrl,
    apiKey,
    company: requiredValue(args, '--company'),
    tag: requiredValue(args, '--tag'),
    file: requiredValue(args, '--file'),
    emails,
    createMissing,
    apply,
    ...(source ? { source } : {}),
  }
}

export function parseListFileContent(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith('#'))
}

export function buildApplyTagListRequest(
  options: Omit<ApplyTagListCliOptions, 'file'>,
  items: string[],
): { url: string; init: RequestInit } {
  if (items.length === 0) {
    throw new Error('O arquivo informado não contém nenhum item válido.')
  }

  const url = `${options.baseUrl.replace(/\/$/, '')}/api/v1/companies/${encodeURIComponent(options.company)}/leads/tags/apply-list`
  const payload: Record<string, unknown> = {
    tag: options.tag,
    ...(options.emails ? { emails: items } : { phones: items }),
    createMissing: options.createMissing,
    dryRun: !options.apply,
    ...(options.source ? { source: options.source } : {}),
  }

  return {
    url,
    init: {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    },
  }
}

export async function applyTagList(
  options: Omit<ApplyTagListCliOptions, 'file'>,
  items: string[],
  fetchImpl: typeof fetch = fetch,
): Promise<ApplyTagListResponse> {
  const request = buildApplyTagListRequest(options, items)
  const response = await fetchImpl(request.url, request.init)
  const body = await response.json().catch(() => ({ error: `Resposta não-JSON (HTTP ${response.status}).` }))
  return { status: response.status, body }
}

async function main() {
  try {
    const parsed = parseApplyTagListArgs(process.argv.slice(2))
    const rawContent = await readFile(path.resolve(parsed.file), 'utf8')
    const items = parseListFileContent(rawContent)
    const result = await applyTagList(parsed, items)
    process.stdout.write(`${JSON.stringify(result.body, null, 2)}\n`)
    if (result.status < 200 || result.status >= 300) process.exitCode = 1
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process[error instanceof HelpRequested ? 'stdout' : 'stderr'].write(`${message}\n`)
    process.exitCode = error instanceof HelpRequested ? 0 : 1
  }
}

if (process.argv[1] && __filename === path.resolve(process.argv[1])) {
  void main()
}
