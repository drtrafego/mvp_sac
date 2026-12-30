// Evento de Fechamento (CRM antigo -> SAC, pedido do Gastão em 30/12/2026,
// Telegram 17598/17600/17603): quando um lead ENTRA numa coluna de contrato
// fechado, o SAC envia ao Meta o evento personalizado "CRM - Contrato Fechado"
// e ao GA4 o evento `crm_contrato_fechado`, igual ao que o CRM antigo fazia em
// dispatchWonConversionIfNeeded (crm-unico, src/server/actions/ad-conversions.ts).
//
// Regras herdadas do CRM antigo, de propósito:
// - ganho = título da coluna (isWonColumn de src/lib/column-semantics.ts do
//   CRM antigo, copiado abaixo sem mudar a lógica). "Não Fechado" e
//   "Atendimento finalizado sem sucesso" são perda; "Finalizados" não é ganho.
// - só a ENTRADA conta (estava fora de ganho e passou a estar dentro); mexer em
//   outro campo, ou gravar a mesma coluna de novo, nunca reenvia.
// - uma conversão por lead e plataforma, para sempre (CRM: "já foi enviado,
//   não duplica"). Aqui isso vem do event_id determinístico + índice único
//   (company_id, event_id) das tabelas meta_conversion_events e
//   ga4_conversion_events.
// - o GA4 só vai com o client_id real guardado no formulário (_ga_client_id);
//   sem ele o CRM antigo recusava o envio, e aqui também.
// - só empresas que o CRM antigo tinha com a integração ATIVA enviam. O SAC
//   guarda pixel e GA4 de empresas que não são de CRM (Gramado, Dr. Lucas,
//   lojas de gateway), e uma coluna "Fechado" ali significa reserva atendida
//   ou venda já registrada pelo gateway, não contrato.
//
// Só transições FUTURAS: nada aqui varre leads antigos, e os escritores em
// lote (sync-agents, importação, operador SAC, troca de colunas) não chamam.
import { and, eq } from 'drizzle-orm'
import { after } from 'next/server'
import { db } from '@/lib/db'
import { recoveryLeads, sacAuditEvents, settings } from '@/lib/db/schema'
import { META_EVENT_NAMES, sendConversionEventDetailed } from '@/lib/meta-conversions-api'
import { stageLabel } from '@/lib/pipeline-stage-audit'

/**
 * Empresas com a integração de conversão ATIVA no CRM antigo em 30/12/2026
 * (tabela ad_conversion_integrations, is_active = true): Casal do Tráfego,
 * Cristina Corretora, Ernesto Ferreira, Esmalteria Unhas Top, IMF
 * Construtora, Wagner Rocha; mais a AutonomIA (292), que o Gastão pediu em
 * 29/12 com coluna "Fechamento" no pipeline padrão. Quem não tiver pixel/token
 * (Meta) ou GA4 completo no SAC é pulado pelos próprios envios, sem erro.
 * Empresa nova de CRM entra aqui junto da prova do pixel dela.
 */
export const CRM_CLOSED_CONVERSION_COMPANY_IDS: ReadonlySet<number> = new Set([
  66572, 66554, 66569, 66571, 66561, 66573, 292,
])

function normalize(title: string | null | undefined): string {
  return (title || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim()
}

// Copiado de crm-unico/src/lib/column-semantics.ts, sem alterar a lógica.
const NEGACAO = /\bnao\b|\bnunca\b|\bperdeu\b|\bdesistiu\b|\brecusou\b|\bdeclinou\b|\bsem\s+(retorno|resposta|interesse|contato|sucesso|fechamento|perfil|condicoes|dinheiro)\b/
const PERDA = /(perdid|perda|lost|arquivad|desqualificad|cancelad|descartad|declinad|recusad|churn|inativ)/
const GANHO = /(fechad|fechou|won|ganh|vendid|venda|contrato|sucesso|convertid|assinad)/
// Acréscimo do SAC (o CRM antigo não tinha): títulos de espera ou envio que citam
// "contrato" mas não são fechamento ("Contrato Enviado", "Aguardando Contrato",
// "Contrato em elaboração", "Pós-venda"). Errar para menos aqui só deixa de
// enviar; errar para mais mandaria uma conversão falsa ao pixel.
const NAO_E_FECHAMENTO = /(enviad|aguard|elabor|minuta|rascunho|pendente|pos[\s-]*venda|negociac|em andamento|sem\s+contrato)/

/** Coluna de negócio ganho pelo título ("Fechado", "Contrato Assinado", "Venda"). */
export function isWonColumnTitle(title: string | null | undefined): boolean {
  const t = normalize(title)
  return GANHO.test(t) && !PERDA.test(t) && !NEGACAO.test(t) && !NAO_E_FECHAMENTO.test(t)
}

/**
 * Etapa de fechamento do SAC: o id nativo `fechado` (pipeline padrão, rótulo
 * "Fechamento") ou uma coluna cujo título o CRM antigo classificaria como ganho.
 */
export function isClosedPipelineStage(stage: string | null | undefined, columns: unknown): boolean {
  if (!stage) return false
  const label = stageLabel(stage, columns)
  if (stage === 'fechado') {
    // Id nativo do pipeline padrão (rótulo "Fechamento"); um rótulo renomeado
    // para outra coisa ("Atendimento Finalizado") deixa de valer.
    const t = normalize(label)
    return t === 'fechamento' || t === 'fechado' || isWonColumnTitle(label)
  }
  return isWonColumnTitle(label)
}

export function isCrmClosedConversionCompany(companyId: number): boolean {
  return CRM_CLOSED_CONVERSION_COMPANY_IDS.has(companyId)
}

export function crmClosedEventId(companyId: number, leadId: number): string {
  return `crm_fechado_${companyId}_${leadId}`
}

function formText(data: unknown, keys: string[]): string | null {
  if (!data || typeof data !== 'object') return null
  const record = data as Record<string, unknown>
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim()) return value.trim()
  }
  return null
}

/** fbc/fbp/user agent gravados pelo site no cadastro (nomes que o CRM antigo lia). */
export function attributionFromFormData(formData: unknown): Record<string, string> {
  const out: Record<string, string> = {}
  const fbc = formText(formData, ['_fbc'])
  const fbp = formText(formData, ['_fbp'])
  const userAgent = formText(formData, ['_user_agent'])
  if (fbc?.startsWith('fb.')) out.fbc = fbc
  if (fbp?.startsWith('fb.')) out.fbp = fbp
  if (userAgent) out.user_agent = userAgent
  return out
}

/** O CRM antigo só mandava session_id com cara de timestamp (>= 9 dígitos); "1" é lixo de LP antiga. */
function validGa4SessionId(value: string | null): string | null {
  return value && /^\d{9,}$/.test(value) ? value : null
}

type ConversionOutcome = { ok: boolean; skipped?: boolean; error?: string }

function outcome(result: ConversionOutcome): ConversionOutcome {
  return {
    ok: result.ok,
    ...(result.skipped ? { skipped: true } : {}),
    ...(result.ok ? {} : { error: String(result.error ?? 'erro desconhecido').slice(0, 200) }),
  }
}

export type ClosedStageConversionResult = {
  dispatched: boolean
  reason?: string
  meta?: ConversionOutcome
  ga4?: ConversionOutcome
}

/**
 * Chamada depois de gravar a etapa do lead (rotas Kanban, Inbox, modal de
 * Leads e API v1). Nunca lança: o lead já foi movido e o envio é secundário.
 * Escopo por empresa: todo SELECT filtra company_id.
 */
export async function dispatchClosedStageConversion(input: {
  companyId: number
  leadId: number
  beforeStage: string | null | undefined
  afterStage: string | null | undefined
}): Promise<ClosedStageConversionResult> {
  try {
    if (input.beforeStage === input.afterStage) return { dispatched: false, reason: 'stage_unchanged' }
    if (process.env.CRM_CLOSED_CONVERSION_DISABLED === '1') return { dispatched: false, reason: 'disabled_by_env' }
    if (!CRM_CLOSED_CONVERSION_COMPANY_IDS.has(input.companyId)) return { dispatched: false, reason: 'company_not_enabled' }

    const [setting] = await db
      .select({ pipelineColumns: settings.pipelineColumns })
      .from(settings)
      .where(eq(settings.companyId, input.companyId))
      .limit(1)
    const columns = setting?.pipelineColumns ?? null
    if (!isClosedPipelineStage(input.afterStage, columns)) return { dispatched: false, reason: 'destination_not_closed' }
    if (isClosedPipelineStage(input.beforeStage, columns)) return { dispatched: false, reason: 'already_closed' }

    const [lead] = await db
      .select({
        id: recoveryLeads.id,
        phone: recoveryLeads.phone,
        email: recoveryLeads.email,
        name: recoveryLeads.name,
        cpfCnpj: recoveryLeads.cpfCnpj,
        city: recoveryLeads.city,
        state: recoveryLeads.state,
        country: recoveryLeads.country,
        zipcode: recoveryLeads.zipcode,
        rawPayload: recoveryLeads.rawPayload,
        formData: recoveryLeads.formData,
        productValue: recoveryLeads.productValue,
      })
      .from(recoveryLeads)
      .where(and(eq(recoveryLeads.id, input.leadId), eq(recoveryLeads.companyId, input.companyId)))
      .limit(1)
    if (!lead) return { dispatched: false, reason: 'lead_not_found' }

    const raw = lead.rawPayload && typeof lead.rawPayload === 'object' && !Array.isArray(lead.rawPayload)
      ? (lead.rawPayload as Record<string, unknown>)
      : {}
    const result = await sendConversionEventDetailed({
      companyId: input.companyId,
      leadId: lead.id,
      eventName: META_EVENT_NAMES.crmClosedContract,
      eventId: crmClosedEventId(input.companyId, lead.id),
      // Lead do Instagram guarda "ig_<id>" no telefone: não é telefone, não vai ao pixel.
      phone: lead.phone && /^ig_/i.test(lead.phone) ? null : lead.phone,
      email: lead.email,
      name: lead.name,
      externalId: lead.cpfCnpj,
      city: lead.city,
      state: lead.state,
      country: lead.country,
      zipcode: lead.zipcode,
      rawPayload: { ...raw, ...attributionFromFormData(lead.formData) },
      // O CRM antigo mandava valor só quando preenchido; produto_value é em centavos.
      value: lead.productValue != null && lead.productValue > 0 ? lead.productValue / 100 : null,
      currency: 'BRL',
      eventTime: new Date(),
      ga4ClientId: formText(lead.formData, ['_ga_client_id', 'ga_client_id']),
      ga4SessionId: validGa4SessionId(formText(lead.formData, ['_ga_session_id', 'ga_session_id'])),
      ga4RequireClientId: true,
    })

    const meta = outcome(result.meta)
    const ga4 = outcome(result.ga4)
    // Reentrada na coluna depois de um envio já feito: nada novo para auditar.
    const alreadySent = (r: ConversionOutcome) => !r.ok && /já enviado antes/.test(r.error ?? '')
    if (alreadySent(meta) && (alreadySent(ga4) || ga4.skipped)) return { dispatched: false, reason: 'already_sent', meta, ga4 }
    // Auditoria sem dado pessoal: de/para da etapa e o desfecho de cada plataforma.
    await db.insert(sacAuditEvents).values({
      companyId: input.companyId,
      leadId: lead.id,
      type: 'closed_contract_conversion',
      actorType: 'system',
      actorName: 'Fechamento CRM',
      referenceType: 'conversion_event',
      referenceId: crmClosedEventId(input.companyId, lead.id),
      payload: {
        event: META_EVENT_NAMES.crmClosedContract,
        from: input.beforeStage ?? null,
        to: input.afterStage ?? null,
        fromLabel: input.beforeStage ? stageLabel(input.beforeStage, columns) : null,
        toLabel: input.afterStage ? stageLabel(input.afterStage, columns) : null,
        meta,
        ga4,
      },
    }).catch(() => { console.error('[lead-stage-conversion] auditoria não gravada', { companyId: input.companyId, leadId: lead.id }) })

    return { dispatched: meta.ok || ga4.ok, meta, ga4 }
  } catch (error) {
    console.error('[lead-stage-conversion] erro no fechamento:', error instanceof Error ? error.message : 'desconhecido')
    return { dispatched: false, reason: 'error' }
  }
}

/**
 * Agenda o despacho para depois da resposta (after) sem atrasar nem quebrar a
 * gravação da etapa. Empresa fora da lista e etapa igual saem na hora, sem
 * agendar nada. Fora de uma requisição do Next (testes, scripts) o `after`
 * lança; nesse caso roda direto e o erro continua engolido.
 */
export function scheduleClosedStageConversion(input: {
  companyId: number
  leadId: number
  beforeStage: string | null | undefined
  afterStage: string | null | undefined
}): void {
  if (input.beforeStage === input.afterStage) return
  if (!CRM_CLOSED_CONVERSION_COMPANY_IDS.has(input.companyId)) return
  const run = () => dispatchClosedStageConversion(input).then(() => undefined)
  try {
    after(run)
  } catch {
    void run()
  }
}
