// Origem do lead e linha do tempo para a aba Detalhes do Atendimento SAC.
//
// Pedido do Gastão em 12/12/2026: "Não tá aparecendo ainda os dados dessa
// pessoa, qual o vídeo que ela veio, qual o criativo que ela veio, enfim,
// cadê o rastreamento disso?". O CRM antigo mostrava um bloco de origem e um
// histórico do lead; este módulo traz o mesmo para o SAC.
//
// Regras deste arquivo:
// - É puro (sem banco, sem fetch): o carregador do servidor monta a entrada e
//   o componente só desenha o resultado. Assim dá para testar sem rede.
// - Só mostra o que está GRAVADO. Nunca chama a Graph API do Meta.
// - Mostrar origem errada é pior que não mostrar. Por isso:
//   * clique em anúncio só vale com auditoria do webhook DESTA empresa
//     (referral accepted=true). O CRIATIVO (nome, ID, link, texto) só aparece
//     com evidência amarrada à empresa e ao criativo: (a) o clique aceito
//     CRIOU o lead (leadIsNew), ou (b) o anúncio está gravado no lead e a
//     conversa deste lead NESTA empresa começou junto com o cadastro (até
//     10 min), sem referral de outro ID. Quem grava anúncio junto com a
//     primeira mensagem é o webhook/sync da própria empresa; uma cópia de
//     outra empresa nasce sem conversa, e mensagem que chega depois não
//     amarra o criativo.
//     Com só o clique, mostra só o clique. O selo do chat lê o mesmo
//     resultado do painel (confirmedAdName);
//   * a assinatura dos leads copiados com anúncio alheio (event_type
//     nina_anuncio, nenhuma mensagem, nenhum referral) ganha aviso forte; outros
//     leads sem conversa no SAC recebem texto neutro;
//   * UTM e gclid são parâmetros de link que qualquer um edita: fonte+meio
//     pagos (lista exata) viram "UTM indica anúncio (declarado)" e gclid vira
//     "<identificador> recebido" (gclid, gbraid ou wbraid, o que veio),
//     sempre sem selo Pago; o valor nunca sai;
//   * origem explícita gravada (mineração, Instagram, LP, checkout...) fica no
//     título, e o anúncio confirmado aparece em linhas próprias;
//   * contato que só recebeu mensagem do bot é "iniciado pela empresa", não
//     "entrou direto".
// - Link só sai para formato conhecido do Meta (post, reel ou vídeo do
//   Instagram/Facebook, montado de novo a partir do id) e para o Gerenciador
//   com ids numéricos. URL de atribuição (landing, referrer) mostra só o host.
//   Texto livre perde caracteres de controle, bidi e largura zero.
// - O texto das mensagens do lead nunca sai daqui: só o tipo e o horário.

import { sanitizeReferralUrl } from './whatsapp/ad-referral'

export type LeadOriginKind =
  | 'ctwa'
  | 'lead_form'
  | 'meta_ads'
  | 'instagram_ad'
  | 'instagram'
  | 'landing_page'
  | 'google_ads'
  | 'mineracao'
  | 'checkout'
  | 'import'
  | 'outreach'
  | 'unconfirmed_ad'
  | 'ad_mark'
  | 'declared_ad'
  | 'company_initiated'
  | 'other'
  | 'direct'

export interface LeadOriginReferralEvent {
  present: boolean | null
  accepted: boolean | null
  sourceType: string | null
  hasClid: boolean | null
  leadIsNew: boolean | null
  occurredAt: string | null
}

export interface LeadOriginStoredReferral {
  campaignName: string | null
  adsetName: string | null
  adName: string | null
  resolvedAt?: string | null
  headline: string | null
  body: string | null
  sourceUrl: string | null
  sourceId: string | null
  mediaType?: 'image' | 'video' | null
  imageUrl?: string | null
  thumbnailUrl?: string | null
}

export interface LeadOriginInput {
  platform: string | null
  channel: string | null
  eventType: string | null
  trackingSource: string | null
  utmMedium: string | null
  utmCampaign: string | null
  utmContent: string | null
  utmTerm: string | null
  utmPlacement: string | null
  adsetName: string | null
  adName: string | null
  metaCampaignId: string | null
  metaAdsetId: string | null
  metaAdId: string | null
  metaFormId: string | null
  metaLeadgenId: string | null
  metaFormName?: string | null
  formIsOrganic?: boolean | null
  hasGoogleClickId: boolean
  /** Quais identificadores do Google vieram (gclid, gbraid, wbraid): só a presença, nunca o valor. */
  googleClickIdTypes?: string[]
  landingPage: string | null
  referrer: string | null
  createdAt: string | null
  firstContactAt: string | null
  firstHumanMessageAt: string | null
  firstHumanMessageChannel: string | null
  adAccountId: string | null
  storedReferral: LeadOriginStoredReferral | null
  /** Primeiro registro de referral do webhook (o do primeiro contato). */
  referralEvent: LeadOriginReferralEvent | null
  /** Primeiro referral ACEITO (clique em anúncio comprovado), se houver. */
  acceptedReferralAt: string | null
  /** Algum clique aceito criou o lead (leadIsNew): os campos de anúncio vieram desse clique. */
  acceptedReferralCreatedLead?: boolean
  /** Primeira mensagem recebida do contato (vínculo do Inbox), para amarrar o referral do sync à conversa. */
  firstInboundAt?: string | null
  /** A primeira mensagem recebida veio do vínculo legado por telefone (sem lead_id). */
  firstInboundLegacy?: boolean
  /** Existe alguma mensagem (qualquer direção) ligada ao lead ou ao telefone dele nesta empresa. */
  hasAnyMessage: boolean
  /** Mensagem recebida do contato, pelo mesmo vínculo do Inbox (lead_id ou telefone). */
  hasInbound: boolean
  /** Mensagem enviada com prova de envio (mesmo critério do Inbox). */
  hasOutbound: boolean
  /** O evento do clique aceito está na lista FINAL do histórico (depois de todos os cortes). */
  acceptedReferralInTimeline?: boolean
}

export interface LeadOriginRow {
  key: string
  label: string
  value: string
  href?: string
  hint?: string
}

export interface LeadOriginCreativeMedia {
  mediaType: 'image' | 'video' | null
  thumbnailUrl: string
}

export interface LeadOriginSummary {
  kind: LeadOriginKind
  title: string
  paid: boolean
  /** Nome do anúncio confirmado (clique desta empresa que criou o lead); null se não houver. O selo do chat usa este campo. */
  confirmedAdName: string | null
  /** Miniatura/imagem segura do criativo quando confirmado (null para leads sem evidência). */
  creativeMedia?: LeadOriginCreativeMedia | null
  rows: LeadOriginRow[]
  notes: string[]
}

export interface LeadAdOrigin {
  campaign: string | null
  adset: string | null
  ad: string | null
}

export type LeadAdInput = Pick<LeadOriginInput,
  'platform' | 'utmCampaign' | 'adsetName' | 'adName' | 'metaAdId' | 'storedReferral' |
  'metaFormId' | 'metaLeadgenId' | 'metaFormName' | 'formIsOrganic' | 'createdAt' |
  'acceptedReferralAt' | 'acceptedReferralCreatedLead' | 'firstInboundAt' | 'firstInboundLegacy'
>

export type LeadTimelineKind =
  | 'entrada'
  | 'anuncio'
  | 'formulario'
  | 'mensagem'
  | 'etapa'
  | 'tag'
  | 'bot'
  | 'atendimento'
  | 'conversao'
  | 'integracao'
  | 'outro'

export interface LeadFormAnswer {
  label: string
  value: string
}

export interface LeadTimelineItem {
  key: string
  at: string
  kind: LeadTimelineKind
  title: string
  detail?: string
  answers?: LeadFormAnswer[]
}

export interface LeadOriginDetails {
  leadId: number
  origin: LeadOriginSummary
  timeline: LeadTimelineItem[]
  timelineTruncated: boolean
}

export const NO_ORIGIN_TITLE = 'Sem marca de origem (entrou direto)'
export const UNCONFIRMED_AD_TITLE = 'Marca de anúncio sem conversa: origem não confirmada'
export const AD_MARK_NO_CONVERSATION_TITLE = 'Marca de anúncio no cadastro (conversa fora do SAC)'
export const AD_MARK_TITLE = 'Marca de anúncio do Meta, anúncio não identificado'
export const COMPANY_INITIATED_TITLE = 'Contato iniciado pela empresa/bot'

const MAX_TEXT = 300
// Controles, bidi (U+202A-202E, U+2066-2069, U+200E/200F), largura zero e BOM.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u061c​-‏‪-‮⁠-⁩﻿]/g

export function cleanText(value: unknown, max = MAX_TEXT): string | null {
  if (value === null || value === undefined) return null
  if (typeof value !== 'string' && typeof value !== 'number') return null
  const text = String(value).replace(UNSAFE_CHARS, ' ').replace(/\s+/g, ' ').trim()
  if (!text) return null
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

export function numericId(value: unknown): string | null {
  const text = cleanText(value, 40)
  return text && /^\d{1,40}$/.test(text) ? text : null
}

/** Converte qualquer data vinda do banco (Date, ISO, formato do Postgres) em ISO UTC. */
export function toIso(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
  if (typeof value !== 'string') return null
  let text = value.trim()
  if (!text) return null
  text = text.replace(' ', 'T')
  // "+00" do Postgres vira "+00:00"; timestamp sem fuso é gravado em UTC.
  text = text.replace(/([+-]\d\d)$/, '$1:00')
  if (!/[zZ]|[+-]\d\d:?\d\d$/.test(text)) text = `${text}Z`
  const date = new Date(text)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function parseHttpUrl(value: unknown): URL | null {
  const text = cleanText(value, 500)
  if (!text) return null
  try {
    const url = new URL(text)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    if (url.username || url.password) return null
    return url
  } catch {
    return null
  }
}

function hostIs(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`)
}

/**
 * Link clicável só para formato conhecido do Meta, montado de novo a partir
 * do código/ID (nada do caminho original além disso passa): post, reel ou
 * IGTV do Instagram; post, vídeo ou reel do Facebook. Encurtadores (fb.me,
 * fb.watch) e qualquer outro caminho não viram link.
 */
export function safeMetaUrl(value: unknown): string | null {
  const safe = sanitizeReferralUrl(value, 500)
  if (!safe) return null
  const url = new URL(safe)
  if (url.protocol !== 'https:') return null
  const host = url.hostname.toLowerCase()
  const path = url.pathname
  if (hostIs(host, 'instagram.com')) {
    const m = /^\/(p|reel|reels|tv)\/([A-Za-z0-9_-]{5,40})\/?$/.exec(path)
    return m ? `https://www.instagram.com/${m[1] === 'reels' ? 'reel' : m[1]}/${m[2]}/${url.search}` : null
  }
  if (hostIs(host, 'facebook.com')) {
    const post = /^\/([A-Za-z0-9.]{1,80})\/(posts|videos)\/(\d{5,30}|pfbid[A-Za-z0-9]{10,80})\/?$/.exec(path)
    if (post) return `https://www.facebook.com/${post[1]}/${post[2]}/${post[3]}/${url.search}`
    const reel = /^\/reel\/(\d{5,30})\/?$/.exec(path)
    if (reel) return `https://www.facebook.com/reel/${reel[1]}/${url.search}`
  }
  return null
}

const META_MEDIA_HOSTS = ['fbcdn.net', 'fbsbx.com', 'cdninstagram.com', 'facebook.com', 'instagram.com'] as const
const SENSITIVE_MEDIA_PARAMS = new Set(['access_token', 'ctwa_clid', 'fbclid'])
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
const MAX_MEDIA_URL = 2000

/**
 * URL de imagem/miniatura de criativo: aceita apenas HTTPS sem credenciais e
 * sem porta customizada nos CDNs da Meta. Bloqueia HTTP, javascript:, data:,
 * hosts arbitrários (SSRF/pixel tracker externo) e remove parâmetros sensíveis.
 */
export function safeMetaMediaUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const raw = value.trim()
  if (!raw || raw.length > MAX_MEDIA_URL) return null
  if (UNSAFE_CHARS.test(raw) || LONE_SURROGATE_RE.test(raw)) return null
  if (!/^https:\/\//i.test(raw)) return null
  const authority = raw.slice('https://'.length).split(/[/?#]/, 1)[0] ?? ''
  if (authority.includes('@')) return null
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return null
  const host = url.hostname.toLowerCase()
  if (!META_MEDIA_HOSTS.some(domain => hostIs(host, domain))) return null
  url.hash = ''
  for (const key of Array.from(url.searchParams.keys())) {
    if (SENSITIVE_MEDIA_PARAMS.has(key.toLowerCase())) url.searchParams.delete(key)
  }
  return url.href.length <= MAX_MEDIA_URL ? url.href : null
}

const MAX_FORM_ANSWERS = 30

export interface ParsedFormData {
  answers: LeadFormAnswer[]
  isOrganic: boolean | null
  sheetName: string | null
}

function parseOrganicFlag(value: unknown): boolean | null {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') return null
  const v = value.trim().toLowerCase()
  if (v === 'true' || v === '1' || v === 'yes' || v === 'sim') return true
  if (v === 'false' || v === '0' || v === 'no' || v === 'nao' || v === 'não') return false
  return null
}

const PRIVATE_FORM_KEY_PARTS = [
  'tel', 'fone', 'phone', 'cel', 'whats', 'zap', 'cpf', 'cnpj', 'rg', 'doc', 'token', 'secret',
  'senha', 'pass', 'key', 'chave', 'auth', 'cred', 'clid', 'email', 'mail', 'cartao', 'card',
  'conta', 'pix', 'cep', 'endereco', 'address',
]
const PRIVATE_FORM_KEY_ALIASES = new Set(['mobile', 'landline', 'gbraid', 'wbraid', 'googleclickid'])
// O fragmento "rg" também ocorre nesses dois rótulos de cargo.
const FORM_ROLE_KEYS = new Set(['cargo', 'qualseucargo'])
const FORM_EMAIL_PATTERN = /[^\s@<>(),;:"]@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+/u
const FORM_TOKEN_PATTERN = /[\p{L}\p{N}_-]{20,}/u

/**
 * Bateu no FORM_TOKEN_PATTERN (20+ caracteres junto, "_"/"-" inclusos) mas
 * parece uma frase real, não um token/segredo colado por engano: pergunta e
 * resposta de formulário (Meta Lead Ads, Planilha Google) vem com espaço
 * virando "_" ("quando_pretende_tomar_uma_decisão") e isso tinha virado o
 * próprio filtro de token, escondendo a pergunta/resposta inteira.
 *
 * 4 rodadas de revisão (qa) mostraram que checar palavra por palavra sempre
 * deixa escapar o formato vizinho (maiúscula misturada -> tudo maiúsculo ->
 * tudo minúsculo -> grupo de 1-2 caracteres sem vogal). O sinal que resistiu
 * às 4 rodadas é a DENSIDADE DE VOGAL DO TEXTO INTEIRO: português/inglês tem
 * vogal em fartura (todo exemplo real do IMF ficou acima de 35%); token/id
 * gerado por máquina, em qualquer tamanho de grupo, fica perto de 0%. Risco
 * residual aceito (documentado, não um bug não visto, medido pelo qa com
 * 20 mil tokens aleatórios reais formato nanoid: ~1 em 10.000 vaza, quando a
 * maiúscula fora da posição 0 e a densidade de vogal cruzam 25% ao mesmo
 * tempo por coincidência). É uma camada complementar de privacidade, não o
 * perímetro de segurança do sistema; aceitável publicar com essa taxa.
 */
const VOGAL = /[aeiouáàâãéêíóôõúAEIOUÁÀÂÃÉÊÍÓÔÕÚ]/
const DENSIDADE_VOGAL_MINIMA = 0.25

function isHumanLikePhrase(text: string): boolean {
  const words = text.split(/[_\s-]+/).filter(Boolean)
  if (words.length < 3) return false
  if (words.some(word => word.length > 18)) return false
  // Maiúscula fora da 1ª letra desqualifica sozinha (sem exigir minúscula
  // junto): alfabeto de token/id gerado por máquina, ninguém digita assim
  // (maiúscula só na 1ª letra, tipo nome próprio, não conta).
  if (words.some(word => /[A-Z]/.test(word.slice(1)))) return false
  const letras = text.match(/\p{L}/gu) ?? []
  if (letras.length === 0) return true
  const vogais = letras.filter(ch => VOGAL.test(ch)).length
  return vogais / letras.length >= DENSIDADE_VOGAL_MINIMA
}

function hasPrivateFormText(value: string): boolean {
  const text = value.normalize('NFKC').replace(UNSAFE_CHARS, '')
  const digitCount = text.match(/\p{Nd}/gu)?.length ?? 0
  if (digitCount >= 7 || FORM_EMAIL_PATTERN.test(text)) return true
  return FORM_TOKEN_PATTERN.test(text) && !isHumanLikePhrase(text)
}

function isDisplayableFormKey(key: string): boolean {
  const text = key.normalize('NFKD').replace(UNSAFE_CHARS, '').trim()
  const words = text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
  const normalized = words.join('')
  if (!normalized || text.startsWith('_') || hasPrivateFormText(key)) return false
  if (FORM_ROLE_KEYS.has(normalized)) return true
  if (PRIVATE_FORM_KEY_ALIASES.has(normalized)) return false
  // Cada palavra separada ("_", espaço) é checada sozinha: achado real, a
  // pergunta "você_procura_..." virava "voce"+"procura" concatenados e a
  // emenda "...ce"+"p..." formava "cep" por acaso, escondendo a pergunta
  // inteira sem ter nada a ver com CEP.
  return !words.some(word => PRIVATE_FORM_KEY_PARTS.some(part => word.includes(part)))
}

function formatFormAnswerValue(value: unknown): string | null {
  const parts = (Array.isArray(value) ? value : [value]).map(part => {
    if (typeof part === 'boolean') return part ? 'Sim' : 'Não'
    if (typeof part === 'string' || (typeof part === 'number' && Number.isFinite(part))) return String(part)
    return null
  })
  if (!parts.every(part => part !== null)) return null
  // Valida o valor inteiro antes de limpar. Sete dígitos espalhados pela lista também bloqueiam a resposta.
  const raw = parts.join(', ')
  if (raw.length > MAX_TEXT || hasPrivateFormText(raw)) return null
  return cleanText(parts.filter(part => part.trim()).join(', '))
}

export function sanitizeFormAnswers(raw: unknown): LeadFormAnswer[] {
  const result: LeadFormAnswer[] = []
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (result.length >= MAX_FORM_ANSWERS) break
      const item = obj(entry)
      const rawLabel = typeof item.label === 'string'
        ? item.label
        : typeof item.question === 'string'
          ? item.question
          : typeof item.name === 'string'
            ? item.name
            : null
      if (!rawLabel || !isDisplayableFormKey(rawLabel)) continue
      const label = cleanText(rawLabel, 120)
      const value = formatFormAnswerValue(item.value ?? item.values)
      if (label && value) result.push({ label, value })
    }
    return result
  }
  const map = obj(raw)
  for (const [rawKey, rawVal] of Object.entries(map)) {
    if (result.length >= MAX_FORM_ANSWERS) break
    if (!isDisplayableFormKey(rawKey)) continue
    const label = cleanText(rawKey, 120)
    const value = formatFormAnswerValue(rawVal)
    if (label && value) result.push({ label, value })
  }
  return result
}

/**
 * Extrai respostas exibíveis e metadados controlados (`_is_organic`, `_sheet_name`)
 * de `form_data`. Só retorna respostas que passam nas verificações de chave e valor.
 */
export function parseFormData(raw: unknown): ParsedFormData {
  const data = obj(raw)
  return {
    answers: sanitizeFormAnswers(data),
    isOrganic: parseOrganicFlag(data._is_organic),
    sheetName: cleanText(data._sheet_name, 120),
  }
}

/** Se o evento gravou respostas, uma lista vazia também é um resultado definitivo. */
export function parseFormEventAnswers(raw: unknown): LeadFormAnswer[] | undefined {
  const payload = obj(raw)
  const key = ['answers', 'formData', 'form_data', 'fields'].find(key => Object.hasOwn(payload, key))
  return key === undefined ? undefined : sanitizeFormAnswers(payload[key])
}

/**
 * URL de atribuição (landing page, referrer, post fora do formato conhecido)
 * vira só o HOST, em texto: caminho, query e fragmento podem levar tokens e
 * quem preenche o formulário controla esse valor. Caminho relativo é do
 * próprio site.
 */
export function attributionUrlText(value: unknown): string | null {
  const text = cleanText(value, 500)
  if (!text) return null
  if (text.startsWith('/') && !text.startsWith('//')) return 'próprio site (caminho relativo)'
  const url = parseHttpUrl(text)
  return url ? cleanText(url.hostname.toLowerCase(), 120) : null
}

/** Link do anúncio no Gerenciador, derivado só de ids numéricos já gravados (sem token). */
export function adsManagerUrl(adAccountId: unknown, adId: unknown): string | null {
  const ad = numericId(adId)
  const rawAccount = cleanText(adAccountId, 60)
  const account = rawAccount ? numericId(rawAccount.replace(/^act_/i, '')) : null
  if (!ad || !account) return null
  return `https://adsmanager.facebook.com/adsmanager/manage/ads?act=${account}&selected_ad_ids=${ad}`
}

function norm(value: string | null | undefined): string {
  return (value || '').trim().toLowerCase()
}

// Marcas genéricas: o próprio webhook do WhatsApp as trata como "sem origem" e
// as troca por meta_ads quando chega referral. Só elas podem virar anúncio por
// causa de um clique registrado depois.
const GENERIC_SOURCES = new Set(['', 'whatsapp_direto', 'whatsapp', 'whatsapp_sac', 'direto', 'direct', 'agente_ia', 'meta_messaging_unattributed'])
const INSTAGRAM_SOURCES = new Set(['instagram', 'instagram_direct', 'ig_direct', 'ig', 'instagram_comment'])
// Fontes cujo próprio nome é de anúncio (gravadas por integração ou seletor).
const META_AD_SOURCES = new Set(['meta_ads', 'nina_anuncio', 'facebook_ad', 'facebook_ads'])
const INSTAGRAM_AD_SOURCES = new Set(['instagram_ad', 'ig_ad'])
// UTM: lista EXATA de fontes e meios pagos (nunca prefixo: "igrejaperfil" não é ig).
const META_UTM_SOURCES = new Set(['facebook', 'fb', 'instagram', 'ig', 'meta', 'facebook_ads', 'fb_ads', 'instagram_ads', 'ig_ads', 'meta_ads', 'facebook_ad', 'instagram_ad', 'ig_ad'])
const GOOGLE_UTM_SOURCES = new Set(['google', 'google_ads', 'googleads', 'adwords'])
const GOOGLE_AD_SOURCES = new Set(['google_ads', 'googleads', 'adwords'])
const PAID_MEDIUMS = new Set(['cpc', 'ppc', 'cpm', 'paid', 'paid_social', 'paidsocial', 'paid-social', 'paid_search', 'paidsearch'])
const CHECKOUT_PLATFORMS = new Set(['hotmart', 'kiwify', 'greenn', 'zouti'])
const SHORTENER_HOSTS = new Set(['fb.me', 'fb.watch', 'm.me', 'bit.ly', 'tinyurl.com', 'l.facebook.com', 'l.instagram.com'])

export function isAdTrackingSource(value: string | null | undefined): boolean {
  const source = norm(value)
  return META_AD_SOURCES.has(source) || INSTAGRAM_AD_SOURCES.has(source)
}

function idLabel(name: string | null, id: string | null): string | null {
  if (name && id) return `${name} · ID ${id}`
  return name || (id ? `ID ${id}` : null)
}

function platformLabel(platform: string | null): string | null {
  const p = norm(platform)
  if (!p) return null
  const labels: Record<string, string> = {
    sac: 'SAC (WhatsApp)', instagram: 'Instagram', hermes: 'Bot Hermes', import_planilha: 'Importação de planilha',
    quiz: 'Quiz / site', hotmart: 'Hotmart', kiwify: 'Kiwify', greenn: 'Greenn', zouti: 'Zouti', meta_lead_ads: 'Meta Lead Ads',
  }
  return labels[p] ?? cleanText(platform, 60)
}

function hasStoredReferral(input: LeadOriginInput): boolean {
  const r = input.storedReferral
  return Boolean(r && (r.sourceId || r.headline || r.adName || r.campaignName))
}

type Classification = { kind: LeadOriginKind; title: string; paid: boolean }

/**
 * Regra única de anúncio, usada pelo painel (e pelo selo do chat, que lê o
 * resultado do painel):
 * - clique: auditoria do webhook desta empresa com referral aceito;
 * - criativo: anúncio gravado no próprio lead (ID ou nome) E um clique aceito
 *   que CRIOU o lead. Mensagem recebida, referral do sync ou clique posterior
 *   sozinhos não confirmam o criativo.
 */
export function hasConfirmedAdEvidence(e: { acceptedReferral: boolean; acceptedReferralCreatedLead: boolean; adIdentity: boolean; conversationAtCreation?: boolean }): boolean {
  if (!e.adIdentity) return false
  return (e.acceptedReferral && e.acceptedReferralCreatedLead) || Boolean(e.conversationAtCreation)
}

/**
 * Janela entre o cadastro e a primeira mensagem recebida (medido no banco em
 * 12/12/2026: 379 de 379 leads do sync de anúncio do Gramado e 6 de 6 do
 * Instagram em até 1 min; as cópias das empresas 292 e 3 não têm conversa).
 */
export const AD_AT_CREATION_WINDOW_MS = 10 * 60_000
export const AD_AT_CREATION_EARLY_MS = 5_000

function conversationAtCreation(input: LeadAdInput): boolean {
  const adId = numericId(input.metaAdId)
  const referralId = numericId(input.storedReferral?.sourceId)
  // Referral gravado de OUTRO anúncio que o do lead: não amarra.
  if (adId && referralId && referralId !== adId) return false
  // Clique aceito que NÃO criou o lead: o anúncio clicado pode ser outro que o
  // gravado (o upsert preserva o antigo e a auditoria não guarda o ID), então
  // a janela não confirma. Medido em 13/12/2026: 0 dos 505 confirmados.
  if (input.acceptedReferralAt && !input.acceptedReferralCreatedLead) return false
  if (!input.firstInboundAt || !input.createdAt) return false
  const delta = new Date(input.firstInboundAt).getTime() - new Date(input.createdAt).getTime()
  if (!Number.isFinite(delta)) return false
  // Mensagem legada (vínculo por telefone, sem lead_id) só vale DEPOIS do
  // cadastro: [cadastro - 5 s, cadastro + 10 min]. Medido: 0 dos 505 dependem
  // dela. Mensagem já vinculada ao lead segue com a janela simétrica: 18 dos
  // 505 (14 reservas do Hermes, 4 Nina da 292) têm a conversa até 7 min ANTES
  // do cadastro, com o mesmo anúncio, e perderiam o criativo sem divergência.
  if (input.firstInboundLegacy) return delta >= -AD_AT_CREATION_EARLY_MS && delta <= AD_AT_CREATION_WINDOW_MS
  return Math.abs(delta) <= AD_AT_CREATION_WINDOW_MS
}

function hasAdIdentity(input: Pick<LeadAdInput, 'metaAdId' | 'adName'>): boolean {
  return Boolean(numericId(input.metaAdId) || cleanText(input.adName))
}

type LeadFormIdentity = Pick<LeadAdInput, 'metaFormId' | 'metaLeadgenId' | 'metaFormName' | 'platform'>

function hasMetaLeadForm(input: LeadFormIdentity): boolean {
  return Boolean(cleanText(input.metaFormId) || cleanText(input.metaLeadgenId) || cleanText(input.metaFormName))
    || norm(input.platform) === 'meta_lead_ads'
}

export function canHaveLeadAdOrigin(input: LeadFormIdentity & Pick<LeadAdInput, 'metaAdId' | 'adName'>): boolean {
  return hasAdIdentity(input) || hasMetaLeadForm(input)
}

export function adEvidence(input: LeadAdInput) {
  const acceptedReferral = Boolean(input.acceptedReferralAt)
  const adIdentity = hasAdIdentity(input)
  const synced = adIdentity && conversationAtCreation(input)
  const creative = hasConfirmedAdEvidence({ acceptedReferral, acceptedReferralCreatedLead: Boolean(input.acceptedReferralCreatedLead), adIdentity, conversationAtCreation: synced })
  return { acceptedReferral, adIdentity, synced, creative, clickOnly: acceptedReferral && !creative }
}

/** Rede de anúncio que a UTM/marca DECLARA (sem provar). */
function declaredAdNetwork(input: LeadOriginInput): 'Meta' | 'Google' | null {
  const source = norm(input.trackingSource)
  const medium = norm(input.utmMedium)
  if (META_AD_SOURCES.has(source) || INSTAGRAM_AD_SOURCES.has(source)) return 'Meta'
  if (META_UTM_SOURCES.has(source) && PAID_MEDIUMS.has(medium)) return 'Meta'
  if (GOOGLE_AD_SOURCES.has(source)) return 'Google'
  if (GOOGLE_UTM_SOURCES.has(source) && PAID_MEDIUMS.has(medium)) return 'Google'
  return null
}

/** Complemento do título de checkout/LP quando há anúncio declarado ou confirmado. */
/** Nome do identificador do Google que veio (nunca o valor): "gbraid", "gclid, wbraid"... ou genérico. */
export function googleIdLabel(input: Pick<LeadOriginInput, 'googleClickIdTypes'>): string {
  const types = (input.googleClickIdTypes ?? []).filter(t => ['gclid', 'gbraid', 'wbraid'].includes(t))
  return types.length ? types.join(', ') : 'identificador de clique do Google'
}

function entrySuffix(input: LeadOriginInput): { suffix: string; paid: boolean } {
  const ev = adEvidence(input)
  if (ev.creative) return { suffix: ' · anúncio do Meta confirmado', paid: true }
  if (ev.acceptedReferral) return { suffix: ' · clique em anúncio do Meta registrado', paid: true }
  if (input.hasGoogleClickId) return { suffix: ` · ${googleIdLabel(input)} recebido (Google Ads declarado)`, paid: false }
  const network = declaredAdNetwork(input)
  if (network) return { suffix: ` · UTM indica anúncio do ${network} (declarado)`, paid: false }
  return { suffix: '', paid: false }
}

function classifyExplicit(input: LeadOriginInput): Classification | null {
  const source = norm(input.trackingSource)
  const platform = norm(input.platform)
  const channel = norm(input.channel)
  const onInstagram = channel === 'instagram' || platform === 'instagram'
  // Origem gravada à mão ou por integração própria vem antes de LP e checkout.
  if (source.startsWith('mineracao') || source === 'nina_outreach' || source.startsWith('google_places')) return { kind: 'mineracao', title: 'Mineração / prospecção ativa', paid: false }
  if (INSTAGRAM_SOURCES.has(source) && onInstagram) return { kind: 'instagram', title: 'Instagram (Direct ou comentário)', paid: false }
  if (source === 'meta_messaging_unattributed' && onInstagram) return { kind: 'instagram', title: 'Instagram sem marca de anúncio', paid: false }
  if (cleanText(input.landingPage) || platform === 'quiz') {
    const { suffix, paid } = entrySuffix(input)
    return { kind: 'landing_page', title: `Landing page / site${suffix}`, paid }
  }
  if (CHECKOUT_PLATFORMS.has(platform)) {
    const { suffix, paid } = entrySuffix(input)
    return { kind: 'checkout', title: `Checkout ${platformLabel(input.platform)}${suffix}`, paid }
  }
  if (platform === 'import_planilha') return { kind: 'import', title: 'Importação de planilha', paid: false }
  if (source === 'brevo_external_history' || source === 'email_inbound') return { kind: 'outreach', title: 'E-mail', paid: false }
  if (onInstagram && !source) return { kind: 'instagram', title: 'Instagram (Direct ou comentário)', paid: false }
  return null
}

export function classifyLeadOrigin(input: LeadOriginInput): Classification {
  const source = norm(input.trackingSource)
  const hasMetaIds = Boolean(numericId(input.metaAdId) || numericId(input.metaAdsetId) || numericId(input.metaCampaignId))
  const evidence = adEvidence(input)

  if (hasMetaLeadForm(input)) {
    return input.formIsOrganic === true
      ? { kind: 'lead_form', title: 'Formulário do Meta (orgânico)', paid: false }
      : { kind: 'lead_form', title: 'Formulário de anúncio do Meta (Lead Ads)', paid: true }
  }

  const explicit = classifyExplicit(input)
  if (explicit) return explicit

  // Clique aceito pelo webhook desta empresa: é anúncio. O criativo só é
  // afirmado quando o clique criou o lead.
  if (evidence.acceptedReferral && (GENERIC_SOURCES.has(source) || META_AD_SOURCES.has(source) || INSTAGRAM_AD_SOURCES.has(source) || META_UTM_SOURCES.has(source))) {
    return evidence.creative
      ? { kind: 'ctwa', title: 'Anúncio Click-to-WhatsApp (Meta)', paid: true }
      : { kind: 'ctwa', title: 'Clique em anúncio Click-to-WhatsApp (criativo não confirmado)', paid: true }
  }

  if (evidence.creative && (META_AD_SOURCES.has(source) || INSTAGRAM_AD_SOURCES.has(source) || GENERIC_SOURCES.has(source))) {
    if (INSTAGRAM_AD_SOURCES.has(source) || norm(input.channel) === 'instagram') return { kind: 'instagram_ad', title: 'Anúncio no Instagram', paid: true }
    if (hasStoredReferral(input) || evidence.acceptedReferral) return { kind: 'ctwa', title: 'Anúncio Click-to-WhatsApp (Meta)', paid: true }
    return { kind: 'meta_ads', title: 'Anúncio do Meta', paid: true }
  }
  // Anúncio confirmado, mas a origem gravada (ou editada à mão) é outra: o
  // título mostra a origem gravada e o anúncio fica nas linhas próprias.
  if (evidence.creative && source) return { kind: 'other', title: registeredOriginTitle(input), paid: false }

  if (input.hasGoogleClickId) return { kind: 'google_ads', title: `Google Ads declarado (${googleIdLabel(input)} recebido no link)`, paid: false }

  const network = declaredAdNetwork(input)
  const adNamedSource = META_AD_SOURCES.has(source) || INSTAGRAM_AD_SOURCES.has(source)
  // UTM de rede+meio pago sem nada gravado de anúncio: é declaração, com ou sem conversa.
  if (network === 'Meta' && !adNamedSource && !hasMetaIds && !hasStoredReferral(input) && !cleanText(input.adName)) {
    return { kind: 'declared_ad', title: 'UTM indica anúncio do Meta (declarado)', paid: false }
  }
  const metaLike = adNamedSource || hasMetaIds || hasStoredReferral(input) || network === 'Meta'
  if (metaLike) {
    if (!input.hasAnyMessage && !input.referralEvent) {
      // Assinatura dos leads copiados com anúncio alheio (empresas 292 e 3).
      if (norm(input.eventType) === 'nina_anuncio') return { kind: 'unconfirmed_ad', title: UNCONFIRMED_AD_TITLE, paid: false }
      return { kind: 'ad_mark', title: AD_MARK_NO_CONVERSATION_TITLE, paid: false }
    }
    return { kind: 'ad_mark', title: AD_MARK_TITLE, paid: false }
  }
  if (network === 'Google') return { kind: 'declared_ad', title: 'UTM indica anúncio do Google (declarado, sem gclid)', paid: false }

  if (GENERIC_SOURCES.has(source)) {
    if (!input.hasInbound && input.hasOutbound) return { kind: 'company_initiated', title: COMPANY_INITIATED_TITLE, paid: false }
    return { kind: 'direct', title: NO_ORIGIN_TITLE, paid: false }
  }
  return { kind: 'other', title: registeredOriginTitle(input), paid: false }
}

function registeredOriginTitle(input: LeadOriginInput): string {
  const sourceLabel = cleanText(input.trackingSource, 60)
  const channelLabel = cleanText(input.channel, 20)
  return `Origem registrada: ${sourceLabel}${channelLabel ? ` (conversa no ${channelLabel === 'whatsapp' ? 'WhatsApp' : channelLabel})` : ''}`
}

function formatDate(iso: string | null): string | null {
  if (!iso) return null
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return null
  return date.toLocaleString('pt-BR', { timeZone: 'America/Sao_Paulo', dateStyle: 'short', timeStyle: 'short' })
}

function matchingAdReferral(input: LeadAdInput): LeadOriginStoredReferral | null {
  const stored = input.storedReferral
  const adId = numericId(input.metaAdId)
  return stored && adId && numericId(stored.sourceId) === adId ? stored : null
}

function resolvedReferralAdName(referral: LeadOriginStoredReferral | null): string | null {
  return cleanText(referral?.resolvedAt) ? cleanText(referral?.adName) : null
}

// A mesma precedência das linhas campaign, adset e ad em Detalhes.
function leadAdNames(input: LeadAdInput, referral: LeadOriginStoredReferral | null): LeadAdOrigin {
  return {
    campaign: cleanText(input.utmCampaign) || cleanText(referral?.campaignName),
    adset: cleanText(input.adsetName) || cleanText(referral?.adsetName),
    ad: resolvedReferralAdName(referral) || cleanText(input.adName) || cleanText(referral?.adName),
  }
}

export function buildConfirmedLeadAdOrigin(input: LeadAdInput): LeadAdOrigin | null {
  const paidForm = hasMetaLeadForm(input) && input.formIsOrganic !== true
  if (!paidForm && !adEvidence(input).creative) return null
  const names = leadAdNames(input, matchingAdReferral(input))
  return names.campaign || names.adset || names.ad ? names : null
}

export function buildLeadOriginSummary(input: LeadOriginInput): LeadOriginSummary {
  const { kind, title, paid } = classifyLeadOrigin(input)
  const rows: LeadOriginRow[] = []
  const notes: string[] = []
  const push = (key: string, label: string, value: string | null, extra?: Pick<LeadOriginRow, 'href' | 'hint'>) => {
    if (value) rows.push({ key, label, value, ...(extra?.href ? { href: extra.href } : {}), ...(extra?.hint ? { hint: extra.hint } : {}) })
  }
  const evidence = adEvidence(input)
  // Criativo só com evidência ligada à empresa e ao criativo (ou formulário
  // de Lead Ads); aparece também quando o título é a origem explícita.
  const showAd = kind === 'lead_form' || evidence.creative

  const adId = numericId(input.metaAdId)
  const fromStored = matchingAdReferral(input)
  const { campaign, adset, ad: adName } = leadAdNames(input, fromStored)
  const headline = cleanText(fromStored?.headline)
  const body = cleanText(fromStored?.body, 200)
  // O referral do sync só entra se é do MESMO anúncio gravado no lead.
  const sourceUrl = safeMetaUrl(fromStored?.sourceUrl)
  const sourceHost = fromStored && !sourceUrl ? attributionUrlText(sanitizeReferralUrl(fromStored.sourceUrl)) : null

  if (showAd) {
    push('campaign', 'Campanha', idLabel(campaign, numericId(input.metaCampaignId)))
    push('adset', 'Conjunto', idLabel(adset, numericId(input.metaAdsetId)))
    // Leads sem referral correspondente podem ter só o título do clique ou
    // o nome gravado pela integração junto com a primeira mensagem.
    const adHint = evidence.creative && !fromStored && adName
      ? (evidence.acceptedReferral ? 'Título do anúncio enviado pela Meta no clique' : 'Nome gravado pela integração junto com a primeira mensagem')
      : undefined
    push('ad', 'Anúncio / criativo', idLabel(adName, adId), { href: adsManagerUrl(input.adAccountId, adId) ?? undefined, hint: adHint })
    if (headline && headline !== adName) push('headline', 'Título do anúncio', headline)
    push('ad_body', 'Texto do anúncio', body)
    if (sourceUrl) push('source_url', 'Post do anúncio', sourceUrl, { href: sourceUrl })
    else if (sourceHost) push('source_url', SHORTENER_HOSTS.has(sourceHost) ? 'Post do anúncio (link encurtado, só o domínio)' : 'Post do anúncio (só o domínio)', sourceHost)
    push('form_name', 'Formulário', cleanText(input.metaFormName, 120))
    push('form', 'Formulário (ID)', cleanText(input.metaFormId, 60))
    push('leadgen', 'Leadgen (ID)', cleanText(input.metaLeadgenId, 60))
  }

  const rawMediaType = norm(fromStored?.mediaType)
  const mediaType: 'image' | 'video' | null = rawMediaType === 'image' || rawMediaType === 'video' ? rawMediaType : null
  const mediaUrl = showAd && fromStored
    ? (mediaType === 'image'
      ? safeMetaMediaUrl(fromStored.imageUrl) ?? safeMetaMediaUrl(fromStored.thumbnailUrl)
      : safeMetaMediaUrl(fromStored.thumbnailUrl) ?? safeMetaMediaUrl(fromStored.imageUrl))
    : null
  const creativeMedia: LeadOriginCreativeMedia | null = mediaUrl ? { mediaType, thumbnailUrl: mediaUrl } : null

  const utms: Array<[string, string | null]> = [
    ['utm_source', cleanText(input.trackingSource, 80)],
    ['utm_medium', cleanText(input.utmMedium, 80)],
    ['utm_campaign', cleanText(input.utmCampaign, 120)],
    ['utm_content', cleanText(input.utmContent, 120)],
    ['utm_term', cleanText(input.utmTerm, 120)],
  ]
  const utmText = utms.filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(' · ')
  push('utms', 'UTMs', utmText || null)
  push('placement', 'Posicionamento', cleanText(input.utmPlacement, 80))
  push('platform', 'Plataforma de entrada', platformLabel(input.platform))
  push('channel', 'Canal da conversa', cleanText(input.channel, 40))
  push('landing', 'Landing page', attributionUrlText(input.landingPage))
  push('referrer', 'Veio de (referrer)', attributionUrlText(input.referrer))
  if (input.hasGoogleClickId) push('gclid', 'Identificador do Google', `${googleIdLabel(input)} recebido (valor não exibido)`)
  push('created', 'Primeira entrada no SAC', formatDate(input.createdAt))
  const firstHuman = formatDate(input.firstHumanMessageAt)
  push('first_human', 'Primeira mensagem do contato', firstHuman ? `${firstHuman}${input.firstHumanMessageChannel ? ` · ${cleanText(input.firstHumanMessageChannel, 30)}` : ''}` : null)

  const ref = input.referralEvent
  const utmSource = cleanText(input.trackingSource, 60)
  if (kind === 'unconfirmed_ad') {
    notes.push('Este lead tem marca de anúncio gravada, mas nenhuma mensagem e nenhum clique registrado. A marca pode ter vindo de sincronização antiga e não ser desta conta. Não use como origem.')
  } else if (kind === 'ad_mark' && !input.hasAnyMessage) {
    notes.push(`A conversa deste lead não está no SAC; a origem vem do cadastro${utmSource ? ` (utm_source=${utmSource})` : ''}, sem anúncio identificado.`)
  } else if (kind === 'ad_mark') {
    notes.push('A marca de origem é de anúncio do Meta, mas não há clique registrado nem anúncio gravado com mensagem do contato que confirme qual anúncio foi.')
  }
  if (kind === 'declared_ad' || /declarado/.test(title)) {
    notes.push('UTM e gclid são parâmetros do link e podem ser editados por quem o compartilha. Sem clique registrado pelo WhatsApp desta empresa ou formulário de Lead Ads, o anúncio não está confirmado.')
  }
  if (showAd || kind === 'ctwa' || kind === 'direct' || kind === 'company_initiated' || kind === 'ad_mark') {
    if (input.acceptedReferralAt) {
      notes.push(`A Meta enviou a marca do anúncio no clique (referral${ref?.sourceType ? ` tipo "${cleanText(ref.sourceType, 20)}"` : ''}${ref?.hasClid ? ', com identificador de clique' : ''}).`)
    } else if (ref && ref.present === false && ref.leadIsNew) {
      notes.push('A Meta não enviou marca de anúncio na primeira mensagem deste contato.')
    } else if (ref?.present && !ref.accepted) {
      notes.push('A Meta enviou um referral, mas sem identificador de anúncio válido.')
    }
  }
  if (evidence.synced && !evidence.acceptedReferral) {
    notes.push('Anúncio confirmado porque foi gravado junto com a primeira mensagem do contato nesta empresa (cadastro e conversa começaram juntos). Não há clique auditado pelo webhook para este lead.')
  }
  if (evidence.clickOnly) {
    notes.push(evidence.adIdentity
      ? 'O clique foi registrado pelo WhatsApp desta empresa, mas o anúncio gravado no lead é anterior ao clique (pode ter vindo de cópia ou sincronização). Por isso nome, ID e criativo não são mostrados.'
      : 'O clique foi registrado pelo WhatsApp desta empresa, mas a Meta não mandou o título nem o ID do anúncio.')
  }
  if (kind === 'ad_mark' && input.hasAnyMessage && (evidence.adIdentity || hasStoredReferral(input))) {
    notes.push('Há anúncio gravado no cadastro, mas nenhum clique registrado pelo WhatsApp desta empresa que o confirme. Por segurança o criativo não é mostrado.')
  }
  const explicitKind = !['ctwa', 'meta_ads', 'instagram_ad', 'lead_form', 'google_ads', 'direct', 'company_initiated', 'unconfirmed_ad', 'ad_mark', 'declared_ad'].includes(kind)
  if (explicitKind && evidence.acceptedReferral) {
    notes.push(`Origem gravada mantida no título. O contato também clicou num anúncio (${formatDate(input.acceptedReferralAt)})${evidence.creative ? ', mostrado nas linhas acima' : ''}${input.acceptedReferralInTimeline ? '; o clique aparece no histórico' : '; o registro do clique ficou fora dos eventos mostrados no histórico'}.`)
  } else if (explicitKind && evidence.creative) {
    notes.push('Origem gravada mantida no título. O anúncio confirmado deste lead aparece nas linhas acima.')
  }
  if (evidence.creative && !campaign && !adset) {
    const onlyTitle = !resolvedReferralAdName(fromStored) && !sourceUrl && !sourceHost && !body
    notes.push(onlyTitle
      ? 'Por enquanto só temos o título e o ID do anúncio. Campanha, conjunto, vídeo e criativo completo dependem da próxima etapa (gravar os dados completos do anúncio na entrada do contato). Use o link do Gerenciador para ver o criativo.'
      : evidence.acceptedReferral
        ? 'Campanha e conjunto não vieram no clique. O SAC não consulta a Meta ao abrir a tela; eles aparecem quando a sincronização do anúncio gravar esses nomes.'
        : 'Campanha e conjunto não foram gravados pela integração. O SAC não consulta a Meta ao abrir a tela.')
  }
  if (kind === 'direct') notes.push('Nenhum anúncio, formulário, landing page ou Instagram registrado para este contato.')
  if (kind === 'company_initiated') notes.push('A conversa começou com mensagem da empresa ou do bot, e o contato ainda não respondeu. Não há marca de entrada.')
  const src = norm(input.trackingSource)
  if (INSTAGRAM_SOURCES.has(src) && kind !== 'instagram') notes.push('A marca de origem cita o Instagram, mas a conversa não é no Instagram.')

  // O selo do chat só vale quando o TÍTULO é de anúncio (não para origem
  // explícita, Google, Instagram orgânico ou valor manual editado).
  const adKind = kind === 'ctwa' || kind === 'meta_ads' || kind === 'instagram_ad' || (kind === 'lead_form' && paid)
  return { kind, title, paid, confirmedAdName: evidence.creative && adKind ? (adName || (adId ? `ID ${adId}` : null)) : null, creativeMedia, rows, notes }
}

// ─── Linha do tempo ──────────────────────────────────────────────────────────

export interface LeadTimelineSources {
  lead: {
    createdAt: string | null
    firstContactAt: string | null
    firstHumanMessageAt: string | null
    firstHumanMessageChannel: string | null
    originTitle: string
    metaFormName?: string | null
    metaFormId?: string | null
    metaLeadgenId?: string | null
    formAnswers?: LeadFormAnswer[]
    formSheetName?: string | null
  }
  auditEvents: Array<{
    id: number
    type: string
    actorType: string | null
    actorName: string | null
    payload: unknown
    occurredAt: string | null
    formAnswers?: LeadFormAnswer[]
  }>
  activity: Array<{ id: number; action: string; agentName: string | null; details: unknown; createdAt: string | null }>
  tags: Array<{ id: number; tag: string; createdBy: string | null; createdAt: string | null }>
  messages: { firstInbound: { at: string | null; type: string | null } | null; firstOutbound: { at: string | null; sentBy: string | null } | null }
  conversions: Array<{ id: number; target: 'meta' | 'ga4'; eventName: string; status: string; at: string | null }>
  /** Alguma fonte veio com mais linhas que o limite (o carregador pede uma a mais). */
  sourceTruncated?: boolean
  auditTruncated?: boolean
}

const STAGE_LABELS: Record<string, string> = {
  novo_contato: 'Novo Contato', em_atendimento: 'Em Atendimento', qualificado: 'Qualificado', agendado: 'Agendado / Reserva',
  compareceu: 'Compareceu', fechado: 'Fechamento', perdido: 'Perdido',
}

const MESSAGE_TYPE_LABELS: Record<string, string> = {
  text: 'texto', audio: 'áudio', ptt: 'áudio', image: 'imagem', video: 'vídeo', document: 'documento', sticker: 'figurinha',
  location: 'localização', contacts: 'contato', reaction: 'reação', template: 'modelo', interactive: 'botão', button: 'botão',
}

function obj(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

const AUDIT_TITLES: Record<string, [LeadTimelineKind, string]> = {
  context_updated: ['atendimento', 'Card de contexto atualizado'],
  assume_case: ['atendimento', 'Atendimento assumido'],
  transfer_case: ['atendimento', 'Atendimento transferido'],
  pause_bot: ['bot', 'Bot pausado'],
  resume_bot: ['bot', 'Bot retomado'],
  internal_note_added: ['atendimento', 'Nota interna adicionada'],
  pending_rule_triggered: ['atendimento', 'Pendência aberta'],
  pending_rule_resolved: ['atendimento', 'Pendência resolvida'],
  opt_out_registrado: ['bot', 'Contato pediu para não receber mensagens (opt-out)'],
  whatsapp_opted_out: ['bot', 'Contato pediu para não receber mensagens (opt-out)'],
  lead_tags_created_with_lead: ['tag', 'Tags marcadas na criação do lead'],
  lead_tags_bulk_updated: ['tag', 'Tags atualizadas em lote'],
  email_received: ['mensagem', 'E-mail recebido'],
  ai_reply_send_failed: ['bot', 'Falha ao enviar resposta do bot'],
  whatsapp_api_blocked: ['bot', 'Envio bloqueado pela API do WhatsApp'],
  mass_dispatch_exception_authorized: ['atendimento', 'Disparo em massa autorizado por exceção'],
  instagram_comment_dm_pause_bypass: ['bot', 'DM de comentário enviada com bot pausado'],
  instagram_comment_dm_blocked: ['bot', 'DM de comentário bloqueada'],
  instagram_comment_follow_check: ['bot', 'Conferência de seguidor no Instagram'],
  instagram_direct_keyword_pause_bypass: ['bot', 'Palavra-chave do Direct respondida com bot pausado'],
  pix_followup_scheduled: ['conversao', 'Lembrete de Pix agendado'],
  pix_followup_cancelled_paid: ['conversao', 'Lembrete de Pix cancelado (pago)'],
}

function formEventName(payload: Record<string, unknown>): string | null {
  return cleanText(payload.formName, 120) ?? cleanText(payload.form_name, 120) ?? cleanText(payload.metaFormName, 120)
}

function formEventSheetName(payload: Record<string, unknown>): string | null {
  return cleanText(payload.sheetName, 120) ?? cleanText(payload.sheet_name, 120)
}

function matchesLegacyForm(event: LeadTimelineSources['auditEvents'][number], lead: LeadTimelineSources['lead']): boolean {
  const payload = obj(event.payload)
  const identifiers = [
    [cleanText(payload.leadgenId ?? payload.metaLeadgenId, 80), cleanText(lead.metaLeadgenId, 80)],
    [cleanText(payload.formId ?? payload.metaFormId, 80), cleanText(lead.metaFormId, 80)],
    [formEventName(payload), cleanText(lead.metaFormName, 120)],
    [formEventSheetName(payload), cleanText(lead.formSheetName, 120)],
  ]
  if (identifiers.some(([submitted, stored]) => submitted && stored && submitted !== stored)) return false
  const occurredAt = toIso(event.occurredAt)
  return identifiers.some(([submitted, stored]) => submitted && submitted === stored)
    || (occurredAt !== null && occurredAt === toIso(lead.createdAt))
}

function auditToItem(
  event: LeadTimelineSources['auditEvents'][number],
  legacyForm?: { name?: string | null; answers: LeadFormAnswer[] },
): LeadTimelineItem | null {
  if (!event.occurredAt) return null
  const payload = obj(event.payload)
  const rawActor = cleanText(event.actorName, 60)
  // Evento antigo gravado com o e-mail da conta (autor sem nome): exibe "Atendente".
  const actor = rawActor?.includes('@') ? 'Atendente' : rawActor
  const by = actor && event.actorType !== 'system' ? ` (por ${actor})` : ''
  const base = { key: `audit-${event.id}`, at: event.occurredAt }
  if (event.type === 'whatsapp_inbound_referral_check') {
    if (payload.accepted) return { ...base, kind: 'anuncio', title: 'Clique em anúncio Click-to-WhatsApp registrado', detail: 'A Meta mandou o referral do anúncio junto da mensagem.' }
    if (payload.present) return { ...base, kind: 'anuncio', title: 'Referral recebido sem anúncio válido' }
    return { ...base, kind: 'entrada', title: 'Primeira mensagem chegou sem marca de anúncio' }
  }
  if (event.type === 'lead_form_submitted') {
    const source = norm(cleanText(payload.source, 40) ?? cleanText(payload.via, 40))
    const sheetName = formEventSheetName(payload)
    const isSheets = source === 'google_sheets' || source === 'sheets' || source === 'planilha' || Boolean(sheetName)
    const formName = formEventName(payload) ?? cleanText(legacyForm?.name, 120)
    const title = isSheets
      ? 'Formulário enviado via Planilha Google'
      : (formName ? `Formulário Meta enviado: ${formName}` : 'Formulário Meta enviado')
    const detailParts = [
      isSheets && formName ? `Formulário: ${formName}` : null,
      sheetName ? `Planilha: ${sheetName}` : null,
    ].filter((part): part is string => Boolean(part))
    const answers = event.formAnswers ?? parseFormEventAnswers(payload) ?? legacyForm?.answers ?? []
    return {
      ...base,
      kind: 'formulario',
      title,
      ...(detailParts.length ? { detail: detailParts.join(' · ') } : {}),
      ...(answers.length ? { answers } : {}),
    }
  }
  if (event.type === 'pipeline_stage_changed') {
    // Fatia 3: de/para gravado pelo Kanban ou pela conversa (pipeline-stage-audit.ts).
    const from = cleanText(payload.fromLabel, 60) ?? cleanText(payload.from, 60)
    const to = cleanText(payload.toLabel, 60) ?? cleanText(payload.to, 60)
    const via = payload.via === 'kanban' ? 'Pelo Kanban' : payload.via === 'inbox' ? 'Pela conversa (Inbox)' : undefined
    return { ...base, kind: 'etapa', title: from && to ? `Etapa: ${from} → ${to}${by}` : `Etapa do funil alterada${by}`, detail: via }
  }
  if (event.type === 'closed_contract_conversion') {
    // Resultado de cada plataforma, do jeito que foi gravado (sem dado pessoal).
    const side = (label: string, value: unknown): string => {
      const r = obj(value)
      if (r.ok === true) return `${label}: enviado`
      if (/já enviado antes/.test(String(r.error ?? ''))) return `${label}: já enviado antes`
      if (r.skipped === true) return `${label}: não enviado${cleanText(r.error, 70) ? ` (${cleanText(r.error, 70)})` : ''}`
      return `${label}: falhou${cleanText(r.error, 70) ? ` (${cleanText(r.error, 70)})` : ''}`
    }
    return { ...base, kind: 'conversao', title: `Fechamento · ${side('Meta', payload.meta)} · ${side('GA4', payload.ga4)}` }
  }
  const known = AUDIT_TITLES[event.type]
  if (known) return { ...base, kind: known[0], title: `${known[1]}${by}` }
  return { ...base, kind: 'outro', title: `Evento do sistema (${cleanText(event.type, 60) ?? 'sem tipo'})` }
}

const ACTIVITY_TITLES: Record<string, [LeadTimelineKind, string]> = {
  update_lead: ['etapa', 'Dados do lead atualizados'],
  create_lead: ['entrada', 'Lead criado'],
  pause_bot: ['bot', 'Bot pausado'],
  resume_bot: ['bot', 'Bot retomado'],
  send_message: ['mensagem', 'Mensagem enviada'],
  delete_lead: ['outro', 'Pedido de exclusão do lead'],
  schedule_followup: ['atendimento', 'Follow-up agendado'],
}

function activityToItem(row: LeadTimelineSources['activity'][number]): LeadTimelineItem | null {
  if (!row.createdAt) return null
  const details = obj(row.details)
  const by = cleanText(row.agentName, 60)
  const suffix = by ? ` (por ${by})` : ''
  const base = { key: `activity-${row.id}`, at: row.createdAt }
  if (row.action === 'update_stage') {
    const stage = cleanText(details.newStage, 40)
    return { ...base, kind: 'etapa', title: stage ? `Etapa alterada para ${STAGE_LABELS[stage] ?? stage}${suffix}` : `Dados comerciais atualizados${suffix}` }
  }
  const known = ACTIVITY_TITLES[row.action]
  if (known) return { ...base, kind: known[0], title: `${known[1]}${suffix}` }
  return { ...base, kind: 'outro', title: `Ação registrada (${cleanText(row.action, 60) ?? 'sem tipo'})${suffix}` }
}

function isOnlyStageUpdate(payload: unknown): boolean {
  const fields = obj(payload).updatedFields
  return Array.isArray(fields) && fields.length === 1 && fields[0] === 'pipelineStage'
}

export const TIMELINE_LIMIT = 80
const DEDUP_WINDOW_MS = 5_000

export function buildLeadTimeline(sources: LeadTimelineSources): { items: LeadTimelineItem[]; truncated: boolean } {
  const items: LeadTimelineItem[] = []
  const { lead } = sources
  if (lead.createdAt) items.push({ key: 'lead-created', at: lead.createdAt, kind: 'entrada', title: 'Entrada no SAC', detail: lead.originTitle })
  const inboundType = cleanText(sources.messages.firstInbound?.type, 30)
  const inboundDetail = inboundType ? `Tipo: ${MESSAGE_TYPE_LABELS[inboundType.toLowerCase()] ?? inboundType}` : undefined
  if (lead.firstHumanMessageAt) items.push({ key: 'first-human', at: lead.firstHumanMessageAt, kind: 'mensagem', title: `Primeira mensagem do contato${lead.firstHumanMessageChannel ? ` (${cleanText(lead.firstHumanMessageChannel, 30)})` : ''}`, detail: inboundDetail })
  else if (sources.messages.firstInbound?.at) items.push({ key: 'first-inbound', at: sources.messages.firstInbound.at, kind: 'mensagem', title: 'Primeira mensagem do contato', detail: inboundDetail })
  if (sources.messages.firstOutbound?.at) {
    const who = norm(sources.messages.firstOutbound.sentBy)
    // Só é "resposta" se o contato escreveu antes; senão foi a empresa que puxou a conversa.
    const inboundAt = sources.messages.firstInbound?.at ?? lead.firstHumanMessageAt
    const isReply = Boolean(inboundAt) && new Date(inboundAt as string).getTime() <= new Date(sources.messages.firstOutbound.at).getTime()
    const actor = who === 'bot' ? 'do bot' : who === 'human' ? 'de um atendente' : null
    const title = isReply
      ? (actor ? `Primeira resposta ${actor}` : 'Primeira resposta enviada')
      : (actor ? `Primeira mensagem enviada (iniciada pela empresa, ${who === 'bot' ? 'bot' : 'atendente'})` : 'Primeira mensagem enviada (iniciada pela empresa)')
    items.push({ key: 'first-outbound', at: sources.messages.firstOutbound.at, kind: 'mensagem', title })
  }
  const auditItems: Array<{ type: string; at: number }> = []
  // Mudar só a etapa pela conversa grava context_updated E pipeline_stage_changed
  // com a MESMA versão gravada (contextVersion): mostra o de/para uma vez. Sem
  // janela de tempo, que podia esconder o evento de outra gravação.
  const stageVersions = new Set(sources.auditEvents.filter(e => e.type === 'pipeline_stage_changed').map(e => obj(e.payload).contextVersion).filter(v => Number.isInteger(v)))
  const formEvents = sources.auditEvents.filter(event => event.type === 'lead_form_submitted')
  const fallbackAnswers = sanitizeFormAnswers(lead.formAnswers)
  // form_data é do cadastro e pode reunir vários envios. Só vincula ao
  // evento legado sem respostas quando há uma única submissão compatível.
  const legacyFormEvent = !sources.auditTruncated && formEvents.length === 1 && matchesLegacyForm(formEvents[0], lead)
    ? formEvents[0]
    : null
  for (const event of sources.auditEvents) {
    if (event.type === 'context_updated' && isOnlyStageUpdate(event.payload) && stageVersions.has(obj(event.payload).contextVersion)) continue
    const item = auditToItem(event, event === legacyFormEvent ? { name: lead.metaFormName, answers: fallbackAnswers } : undefined)
    if (!item) continue
    items.push(item)
    auditItems.push({ type: event.type, at: new Date(item.at).getTime() })
  }
  if (fallbackAnswers.length > 0 && formEvents.length === 0 && !sources.auditTruncated && lead.createdAt) {
    const sheetName = cleanText(lead.formSheetName, 120)
    const formName = cleanText(lead.metaFormName, 120)
    const title = formName
      ? `Formulário Meta enviado: ${formName}`
      : (sheetName ? 'Formulário enviado via Planilha Google' : 'Formulário Meta enviado')
    items.push({
      key: 'lead-form-fallback',
      at: lead.createdAt,
      kind: 'formulario',
      title,
      ...(sheetName ? { detail: `Planilha: ${sheetName}` } : {}),
      answers: fallbackAnswers,
    })
  }
  for (const row of sources.activity) {
    const item = activityToItem(row)
    if (!item) continue
    // A rota de pausa grava auditoria E activity log: mostra uma vez só.
    if (row.action === 'pause_bot' || row.action === 'resume_bot') {
      const at = new Date(item.at).getTime()
      if (auditItems.some(a => a.type === row.action && Math.abs(a.at - at) <= DEDUP_WINDOW_MS)) continue
    }
    items.push(item)
  }
  for (const tag of sources.tags) {
    if (!tag.createdAt) continue
    const by = cleanText(tag.createdBy, 60)
    items.push({ key: `tag-${tag.id}`, at: tag.createdAt, kind: 'tag', title: `Tag "${cleanText(tag.tag, 60)}" adicionada${by ? ` (por ${by})` : ''}` })
  }
  for (const conversion of sources.conversions) {
    if (!conversion.at) continue
    items.push({ key: `conv-${conversion.target}-${conversion.id}`, at: conversion.at, kind: 'conversao', title: `Conversão ${cleanText(conversion.eventName, 40)} para ${conversion.target === 'meta' ? 'a Meta' : 'o GA4'}: ${cleanText(conversion.status, 20)}` })
  }
  const valid = items.filter(item => !Number.isNaN(new Date(item.at).getTime()))
  valid.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime() || a.key.localeCompare(b.key))
  return { items: valid.slice(0, TIMELINE_LIMIT), truncated: valid.length > TIMELINE_LIMIT || Boolean(sources.sourceTruncated) }
}

export function formatTimelineDate(iso: string): string {
  return formatDate(iso) ?? iso
}

// ─── Edição da origem no chat ────────────────────────────────────────────────
// O bloco Detalhes só rebusca depois que o PATCH gravou: o contador
// refreshKey sobe no 'saved', nunca no 'start'.

export interface OriginEditState { value: string | null; previous: string | null; saving: boolean; refreshKey: number }
export type OriginEditEvent = { type: 'start'; next: string } | { type: 'saved' } | { type: 'failed' } | { type: 'server'; value: string | null }

export function originEditReducer(state: OriginEditState, event: OriginEditEvent): OriginEditState {
  if (event.type === 'start') return { ...state, previous: state.value, value: event.next, saving: true }
  if (event.type === 'saved') return { ...state, previous: null, saving: false, refreshKey: state.refreshKey + 1 }
  if (event.type === 'server') {
    // Origem que o servidor devolveu (polling; outra aba pode ter salvo). Edição
    // local pendente vence; mudou de fato: troca o selo e rebusca o Detalhes.
    if (state.saving || state.previous !== null || state.value === event.value) return state
    return { ...state, value: event.value, refreshKey: state.refreshKey + 1 }
  }
  return { ...state, value: state.previous, previous: null, saving: false }
}

// ─── Revalidação da origem com a conversa aberta ─────────────────────────────
// Chegou mensagem RECEBIDA nova (id maior que a maior já vista)? A primeira
// observação só registra a marca (não rebusca: a origem acabou de ser buscada
// ao abrir a conversa). Carregar mensagens antigas não muda a maior.

/**
 * Marca inicial a partir das mensagens com que a conversa abriu (1.3a). Sem
 * nenhuma recebida, a marca é 0: a PRIMEIRA resposta do contato (0 → 1) já
 * rebusca a origem, e o painel deixa de dizer que ele ainda não respondeu.
 */
export function initialInboundMark(messages: ReadonlyArray<{ id: number; direction: string }>): number {
  return nextInboundMark(null, messages).mark ?? 0
}

/** A versão gravada AVANÇOU (qualquer gravação versionada, inclusive mover e devolver a etapa)? */
export function contextVersionAdvanced(previous: number | null, incoming: { contextVersion?: number | null }): boolean {
  const next = incoming.contextVersion
  return typeof next === 'number' && Number.isInteger(next) && (previous === null || next > previous)
}

/** A etapa GRAVADA mudou (polling ou resposta do servidor)? Então o Histórico tem evento novo. */
export function persistedStageChanged(previous: string | null, incoming: { pipelineStage?: string | null }): boolean {
  return 'pipelineStage' in incoming && (incoming.pipelineStage ?? null) !== previous
}

export function nextInboundMark(previous: number | null, messages: ReadonlyArray<{ id: number; direction: string }>): { mark: number | null; revalidate: boolean } {
  let max: number | null = null
  for (const m of messages) if (m.direction === 'inbound' && Number.isInteger(m.id) && (max === null || m.id > max)) max = m.id
  if (max === null) return { mark: previous, revalidate: false }
  if (previous === null) return { mark: max, revalidate: false }
  return max > previous ? { mark: max, revalidate: true } : { mark: previous, revalidate: false }
}
