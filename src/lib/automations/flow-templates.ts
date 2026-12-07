import type { AutomationTrigger } from './catalog'
import { AUTOMATION_CART_ENABLED } from './constants'
import { defaultStopOnForTrigger } from './mapping'
import type { FlowSave, Step } from './schemas'

// Modelos prontos de automação de venda. São só dados: o fluxo sai pelo mesmo caminho do editor
// (POST /api/automacoes e depois PUT com o fluxo), então passa pela mesma validação de sempre.
// Os textos são mensagens simples de WhatsApp (bloco "Mensagem de texto") e usam só variáveis
// que todas as plataformas mandam no evento do modelo (nada de {link_checkout}, que quase nenhuma manda). Em "esperarMinutos" a espera é contada a partir do bloco anterior.

export type TemplateStepDef =
  | { tipo: 'texto'; esperarMinutos: number; texto: string }
  | { tipo: 'verificar_compra'; esperarMinutos: number }

export interface AutomationFlowTemplate {
  id: string
  titulo: string
  descricao: string
  nomeSugerido: string
  evento: AutomationTrigger
  maxPor24h: number
  etapas: readonly TemplateStepDef[]
}

const MINUTO = 1
const HORA = 60 * MINUTO
const DIA = 24 * HORA

export const AUTOMATION_FLOW_TEMPLATES: readonly AutomationFlowTemplate[] = [
  {
    id: 'recuperar-boleto',
    titulo: 'Recuperar boleto',
    descricao:
      'Confere se o boleto foi pago e, se não foi, lembra a pessoa em 30 minutos, 1 dia e 2 dias.',
    nomeSugerido: 'Recuperar boleto',
    evento: 'boleto_gerado',
    maxPor24h: 2,
    etapas: [
      { tipo: 'verificar_compra', esperarMinutos: 30 * MINUTO },
      {
        tipo: 'texto',
        esperarMinutos: 0,
        texto:
          'Oi, {primeiro_nome}! Vi que você gerou o boleto do {produto}. Se ainda quiser pagar, o código está aqui:\n\n{boleto_codigo}\n\nOu abra o boleto neste link: {boleto_url}',
      },
      { tipo: 'verificar_compra', esperarMinutos: DIA },
      {
        tipo: 'texto',
        esperarMinutos: 0,
        texto:
          '{primeiro_nome}, ainda não vi o pagamento do boleto do {produto}. Ficou alguma dúvida? Me conta por aqui que eu te ajudo a finalizar.',
      },
      { tipo: 'verificar_compra', esperarMinutos: DIA },
      {
        tipo: 'texto',
        esperarMinutos: 0,
        texto:
          '{primeiro_nome}, só passando para lembrar do boleto do {produto}. Se ele já venceu ou você precisa de ajuda para gerar outro, me chama por aqui. O link do boleto: {boleto_url}',
      },
    ],
  },
  {
    id: 'lembrete-pix',
    titulo: 'Lembrete de Pix',
    descricao:
      'Confere se o Pix foi pago e, se não foi, manda o código para copiar em 15 minutos e um lembrete 2 horas depois.',
    nomeSugerido: 'Lembrete de Pix',
    evento: 'pix_gerado',
    maxPor24h: 2,
    etapas: [
      { tipo: 'verificar_compra', esperarMinutos: 15 * MINUTO },
      {
        tipo: 'texto',
        esperarMinutos: 0,
        texto:
          'Oi, {primeiro_nome}! Seu Pix do {produto} foi gerado e ainda não caiu. Para pagar, é só copiar e colar este código no app do seu banco:\n\n{pix_codigo}',
      },
      { tipo: 'verificar_compra', esperarMinutos: 2 * HORA },
      {
        tipo: 'texto',
        esperarMinutos: 0,
        texto:
          '{primeiro_nome}, ainda não vi o pagamento do Pix do {produto}. Se o código expirou ou você precisa de ajuda para pagar, me responde por aqui que eu te ajudo.',
      },
    ],
  },
  {
    id: 'carrinho-3-toques',
    titulo: 'Carrinho abandonado em 3 toques',
    descricao:
      'Quando a pessoa começa a comprar e para, manda 3 mensagens espaçadas, e para sozinho se ela comprar.',
    nomeSugerido: 'Carrinho abandonado em 3 toques',
    evento: 'carrinho_abandonado',
    maxPor24h: 3,
    etapas: [
      { tipo: 'verificar_compra', esperarMinutos: 30 * MINUTO },
      {
        tipo: 'texto',
        esperarMinutos: 0,
        texto:
          'Oi, {primeiro_nome}! Vi que você começou a comprar o {produto} e não terminou. Ficou alguma dúvida? Se quiser, me responde aqui que eu te ajudo a finalizar.',
      },
      { tipo: 'verificar_compra', esperarMinutos: 90 * MINUTO },
      {
        tipo: 'texto',
        esperarMinutos: 0,
        texto:
          '{primeiro_nome}, ainda dá para finalizar a compra do {produto}. Se tiver qualquer dúvida sobre o conteúdo, o pagamento ou o acesso, me responde por aqui.',
      },
      { tipo: 'verificar_compra', esperarMinutos: DIA },
      {
        tipo: 'texto',
        esperarMinutos: 0,
        texto:
          '{primeiro_nome}, por último: se o {produto} ainda faz sentido para você, é só me chamar por aqui que eu te ajudo a concluir.',
      },
    ],
  },
  {
    id: 'cartao-recusado',
    titulo: 'Cartão recusado',
    descricao:
      'Quando o cartão não passa, avisa em 30 minutos e lembra de novo 3 horas depois, sugerindo outro cartão ou outra forma de pagar.',
    nomeSugerido: 'Cartão recusado',
    evento: 'cartao_recusado',
    maxPor24h: 2,
    etapas: [
      { tipo: 'verificar_compra', esperarMinutos: 30 * MINUTO },
      {
        tipo: 'texto',
        esperarMinutos: 0,
        texto:
          'Oi, {primeiro_nome}! O pagamento do {produto} no cartão não passou. Se quiser tentar de novo, pode usar outro cartão ou outra forma de pagamento. Se precisar de ajuda, me responde aqui.',
      },
      { tipo: 'verificar_compra', esperarMinutos: 3 * HORA },
      {
        tipo: 'texto',
        esperarMinutos: 0,
        texto:
          '{primeiro_nome}, se você ainda quiser concluir a compra do {produto} e o cartão deu problema, tente outro cartão ou outra forma de pagamento. Me chama por aqui se precisar de ajuda.',
      },
    ],
  },
  {
    id: 'pos-compra-3-dias',
    titulo: 'Boas-vindas depois da compra',
    descricao:
      'Agradece na hora, pergunta no dia seguinte se a pessoa conseguiu acessar e volta a falar no terceiro dia.',
    nomeSugerido: 'Boas-vindas depois da compra',
    evento: 'compra_aprovada',
    maxPor24h: 2,
    etapas: [
      {
        tipo: 'texto',
        esperarMinutos: 0,
        texto:
          '{primeiro_nome}, sua compra do {produto} foi aprovada! Seja bem-vindo(a). Qualquer dúvida sobre o acesso, é só responder aqui.',
      },
      {
        tipo: 'texto',
        esperarMinutos: DIA,
        texto:
          'Oi, {primeiro_nome}! Conseguiu acessar o {produto}? Se algo travou, me conta que eu ajudo.',
      },
      {
        tipo: 'texto',
        esperarMinutos: 2 * DIA,
        texto:
          '{primeiro_nome}, como está sendo com o {produto}? Se tiver uma dúvida ou uma sugestão, pode mandar por aqui.',
      },
    ],
  },
]

// O carrinho abandonado nasce bloqueado no motor (AUTOMATION_CART_ENABLED): enquanto estiver desligado,
// o modelo de carrinho não é oferecido, para ninguém criar um rascunho que não consegue ativar.
export function listAvailableFlowTemplates(): readonly AutomationFlowTemplate[] {
  return AUTOMATION_FLOW_TEMPLATES.filter(
    template => AUTOMATION_CART_ENABLED || template.evento !== 'carrinho_abandonado',
  )
}

export function getAutomationFlowTemplate(id: string): AutomationFlowTemplate | null {
  return listAvailableFlowTemplates().find(template => template.id === id) ?? null
}

/**
 * Monta o fluxo completo (corpo do PUT /api/automacoes/:id) de um modelo.
 * `revisao` vem da resposta do POST de criação. `makeKey` gera a chave única de cada etapa.
 */
export function buildFlowFromTemplate(
  template: AutomationFlowTemplate,
  input: {
    revisao: number
    nome: string
    plataforma: FlowSave['gatilho']['plataforma']
    makeKey: () => string
  },
): FlowSave {
  const etapas: Step[] = template.etapas.map(def =>
    def.tipo === 'texto'
      ? { chave: input.makeKey(), tipo: 'texto', esperarMinutos: def.esperarMinutos, ativo: true, texto: def.texto }
      : { chave: input.makeKey(), tipo: 'verificar_compra', esperarMinutos: def.esperarMinutos, ativo: true },
  )
  return {
    revisao: input.revisao,
    nome: input.nome,
    gatilho: { plataforma: input.plataforma, evento: template.evento, produtoIds: [] },
    regras: {
      janela: null,
      pararQuando: defaultStopOnForTrigger(template.evento),
      maxPor24h: template.maxPor24h,
    },
    etapas,
  }
}
