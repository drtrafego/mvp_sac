// Documentação estruturada e funções puras da API de eventos das Automações de venda (fatia 8).
// Mantido sem React e sem Zod para poder ser importado na interface sem aumentar o bundle do navegador.
import {
  API_EVENT_MAX_BODY_BYTES,
  API_EVENT_RATE_LIMIT_PER_MINUTE,
} from '@/lib/automations/api-events/constants'
import {
  API_EVENTS,
  requiredFieldsFor,
  type ApiEventName,
} from '@/lib/automations/api-events/fields'

export const ENDPOINT_PATH = '/api/webhooks/eventos/'
export const PLACEHOLDER_TOKEN = 'SUA_CHAVE_AQUI'
export const MAX_BODY_KB = Math.round(API_EVENT_MAX_BODY_BYTES / 1024)
export const RATE_LIMIT_PER_MINUTE = API_EVENT_RATE_LIMIT_PER_MINUTE

export const DOC_SECTION_TITLES = [
  'Endereço',
  'Autenticação',
  'Formato do evento',
  'Eventos aceitos',
  'Exemplo para copiar',
  'Respostas e erros',
  'Reenvio e repetição',
  'Consentimento',
] as const

export const PLATFORM_NOTICE_TEXT =
  "Regras com plataforma 'Qualquer plataforma' também recebem eventos desta API. Para uma regra só da API, escolha 'API própria'."

export const CENTS_NOTE_TEXT =
  'valor_centavos é inteiro em centavos (R$ 497,00 = 49700).'

export const RETRY_NOTE_TEXT =
  'Se receber erro 500, 429 ou não receber resposta, envie de novo o MESMO corpo. O SAC reconhece o evento repetido (mesma transacao e mesmo evento) e não envia mensagem em dobro.'

export interface ApiEventExamplePayload {
  evento: ApiEventName
  transacao: string
  cliente: {
    nome?: string
    telefone: string
    consentimento_whatsapp?: boolean
  }
  produto: {
    id: string
    nome?: string
  }
  valor_centavos?: number
  checkout_url?: string
  pagamento?: {
    forma?: 'boleto' | 'pix' | 'cartao_credito' | 'cartao_debito' | 'outro'
    parcelas?: number
    boleto_url?: string
    boleto_codigo?: string
    pix_codigo?: string
  }
}

export interface EventDocItem {
  evento: ApiEventName
  rotulo: string
  descricao: string
  obrigatorios: readonly string[]
  exemplo: ApiEventExamplePayload
}

export interface FieldDocItem {
  campo: string
  tipo: string
  regra: string
  obrigatorio: string
}

export interface ErrorDocItem {
  status: number
  codigo: string
  quando: string
  oQueFazer: string
}

interface EventDocMeta {
  rotulo: string
  descricao: string
  exemplo: ApiEventExamplePayload
}

const EVENT_DOC_META: Record<ApiEventName, EventDocMeta> = {
  boleto_gerado: {
    rotulo: 'Boleto gerado',
    descricao: 'Dispara automações de recuperação quando um boleto é emitido e ainda não foi pago.',
    exemplo: {
      evento: 'boleto_gerado',
      transacao: 'PED-1001',
      cliente: {
        nome: 'Maria Silva',
        telefone: '+55 (11) 99999-0001',
        consentimento_whatsapp: true,
      },
      produto: {
        id: 'curso-exemplo',
        nome: 'Curso Exemplo',
      },
      valor_centavos: 49700,
      pagamento: {
        forma: 'boleto',
        parcelas: 1,
        boleto_url: 'https://exemplo.com/boleto/1001',
        boleto_codigo: '34191.79001 01043.510047 91020.150008 2 91070026000',
      },
    },
  },
  pix_gerado: {
    rotulo: 'Pix gerado',
    descricao: 'Dispara automações de recuperação quando um código Pix é gerado e ainda não foi pago.',
    exemplo: {
      evento: 'pix_gerado',
      transacao: 'PED-1002',
      cliente: {
        nome: 'Maria Silva',
        telefone: '+55 (11) 99999-0001',
        consentimento_whatsapp: true,
      },
      produto: {
        id: 'curso-exemplo',
        nome: 'Curso Exemplo',
      },
      valor_centavos: 49700,
      pagamento: {
        forma: 'pix',
        pix_codigo:
          '00020126360014br.gov.bcb.pix0114exemplo10025204000053039865802BR5911MARIA_SILVA6009SAO_PAULO6304ABCD',
      },
    },
  },
  carrinho_abandonado: {
    rotulo: 'Carrinho abandonado',
    descricao:
      'Registra o abandono de checkout no SAC. O gatilho de carrinho abandonado só dispara automação para empresas habilitadas pela equipe; nas demais o motor mantém o carrinho desligado.',
    exemplo: {
      evento: 'carrinho_abandonado',
      transacao: 'PED-1003',
      cliente: {
        nome: 'Maria Silva',
        telefone: '+55 (11) 99999-0001',
        consentimento_whatsapp: true,
      },
      produto: {
        id: 'curso-exemplo',
        nome: 'Curso Exemplo',
      },
      valor_centavos: 49700,
      checkout_url: 'https://exemplo.com/checkout/1003',
    },
  },
  cartao_recusado: {
    rotulo: 'Cartão recusado',
    descricao: 'Dispara automações de recuperação quando a tentativa de pagamento no cartão é recusada.',
    exemplo: {
      evento: 'cartao_recusado',
      transacao: 'PED-1004',
      cliente: {
        nome: 'Maria Silva',
        telefone: '+55 (11) 99999-0001',
        consentimento_whatsapp: true,
      },
      produto: {
        id: 'curso-exemplo',
        nome: 'Curso Exemplo',
      },
      valor_centavos: 49700,
      pagamento: {
        forma: 'cartao_credito',
        parcelas: 12,
      },
    },
  },
  compra_cancelada: {
    rotulo: 'Compra cancelada',
    descricao:
      'Dispara automações de recuperação quando uma compra é cancelada. Não encerra inscrições de outros eventos.',
    exemplo: {
      evento: 'compra_cancelada',
      transacao: 'PED-1005',
      cliente: {
        nome: 'Maria Silva',
        telefone: '+55 (11) 99999-0001',
        consentimento_whatsapp: true,
      },
      produto: {
        id: 'curso-exemplo',
        nome: 'Curso Exemplo',
      },
      valor_centavos: 49700,
    },
  },
  compra_aprovada: {
    rotulo: 'Compra aprovada',
    descricao:
      'Para sozinho as recuperações abertas do pedido e dispara automações de boas-vindas, se houver regra ativa.',
    exemplo: {
      evento: 'compra_aprovada',
      transacao: 'PED-1001',
      cliente: {
        nome: 'Maria Silva',
        telefone: '+55 (11) 99999-0001',
        consentimento_whatsapp: true,
      },
      produto: {
        id: 'curso-exemplo',
        nome: 'Curso Exemplo',
      },
      valor_centavos: 49700,
      pagamento: {
        forma: 'boleto',
        parcelas: 1,
      },
    },
  },
  reembolso: {
    rotulo: 'Reembolso',
    descricao:
      'Para sozinho as inscrições abertas do pedido e cancela envios pendentes. Não inicia novas automações.',
    exemplo: {
      evento: 'reembolso',
      transacao: 'PED-1001',
      cliente: {
        telefone: '+55 (11) 99999-0001',
      },
      produto: {
        id: 'curso-exemplo',
      },
    },
  },
}

export const EVENT_DOCS: readonly EventDocItem[] = API_EVENTS.map(evento => ({
  evento,
  rotulo: EVENT_DOC_META[evento].rotulo,
  descricao: EVENT_DOC_META[evento].descricao,
  obrigatorios: requiredFieldsFor(evento),
  exemplo: EVENT_DOC_META[evento].exemplo,
}))

export const FIELD_DOCS: readonly FieldDocItem[] = [
  {
    campo: 'evento',
    tipo: 'texto (lista fixa)',
    regra: 'Um dos 7 eventos aceitos pela API.',
    obrigatorio: 'Sempre',
  },
  {
    campo: 'transacao',
    tipo: 'texto (1 a 100)',
    regra: 'Código único do pedido no seu sistema (letras, números e . _ : / -).',
    obrigatorio: 'Sempre',
  },
  {
    campo: 'ocorrido_em',
    tipo: 'data ISO 8601 com fuso',
    regra:
      'Ex.: 2026-12-07T10:00:00-03:00. Padrão: hora do recebimento (até 5 min no futuro e 365 dias no passado).',
    obrigatorio: 'Opcional',
  },
  {
    campo: 'cliente.nome',
    tipo: 'texto (1 a 120)',
    regra: 'Nome da pessoa, em uma única linha.',
    obrigatorio: 'Exceto reembolso',
  },
  {
    campo: 'cliente.telefone',
    tipo: 'texto (8 a 25)',
    regra: 'Telefone com DDD (10 a 15 dígitos). Ex.: +55 (11) 99999-0001.',
    obrigatorio: 'Sempre',
  },
  {
    campo: 'cliente.email',
    tipo: 'e-mail (até 200)',
    regra: 'Endereço de e-mail válido.',
    obrigatorio: 'Opcional',
  },
  {
    campo: 'cliente.documento',
    tipo: 'texto (até 30)',
    regra: 'CPF ou CNPJ com ou sem pontuação.',
    obrigatorio: 'Opcional',
  },
  {
    campo: 'cliente.cidade',
    tipo: 'texto (até 100)',
    regra: 'Cidade do cliente.',
    obrigatorio: 'Opcional',
  },
  {
    campo: 'cliente.estado',
    tipo: 'texto (até 60)',
    regra: 'Estado ou UF do cliente.',
    obrigatorio: 'Opcional',
  },
  {
    campo: 'cliente.consentimento_whatsapp',
    tipo: 'booleano',
    regra: 'true ou false (nunca texto "true"). Libera gatilhos quando a empresa exige consentimento.',
    obrigatorio: 'Opcional',
  },
  {
    campo: 'produto.id',
    tipo: 'texto (1 a 200)',
    regra: 'Código do produto no seu sistema. Casa com "Produtos e variáveis".',
    obrigatorio: 'Sempre',
  },
  {
    campo: 'produto.nome',
    tipo: 'texto (1 a 300)',
    regra: 'Nome do produto exibido no catálogo e nas mensagens.',
    obrigatorio: 'Exceto reembolso',
  },
  {
    campo: 'valor_centavos',
    tipo: 'inteiro (0 a 100000000)',
    regra: CENTS_NOTE_TEXT,
    obrigatorio: 'Exceto reembolso',
  },
  {
    campo: 'checkout_url',
    tipo: 'URL https (até 2000)',
    regra: 'Endereço https para a pessoa retomar o pedido.',
    obrigatorio: 'Opcional',
  },
  {
    campo: 'pagamento.forma',
    tipo: 'texto (lista fixa)',
    regra: 'boleto, pix, cartao_credito, cartao_debito ou outro. Deve combinar com o evento.',
    obrigatorio: 'Conforme o evento',
  },
  {
    campo: 'pagamento.parcelas',
    tipo: 'inteiro (1 a 24)',
    regra: 'Quantidade de parcelas da compra.',
    obrigatorio: 'Conforme o evento',
  },
  {
    campo: 'pagamento.boleto_url',
    tipo: 'URL https (até 2000)',
    regra: 'Link do boleto. Permitido apenas no evento boleto_gerado.',
    obrigatorio: 'Em boleto_gerado',
  },
  {
    campo: 'pagamento.boleto_codigo',
    tipo: 'texto (10 a 200)',
    regra: 'Linha digitável (apenas dígitos, espaço e ponto). Permitido apenas em boleto_gerado.',
    obrigatorio: 'Em boleto_gerado',
  },
  {
    campo: 'pagamento.boleto_validade',
    tipo: 'data ISO 8601 com fuso',
    regra: 'Vencimento do boleto. Permitido apenas em boleto_gerado.',
    obrigatorio: 'Opcional em boleto_gerado',
  },
  {
    campo: 'pagamento.pix_codigo',
    tipo: 'texto (10 a 1500)',
    regra: 'Código Pix copia e cola sem espaços. Permitido apenas em pix_gerado.',
    obrigatorio: 'Em pix_gerado',
  },
  {
    campo: 'pagamento.pix_validade',
    tipo: 'data ISO 8601 com fuso',
    regra: 'Vencimento do Pix. Permitido apenas em pix_gerado.',
    obrigatorio: 'Opcional em pix_gerado',
  },
]

export const ERROR_DOCS: readonly ErrorDocItem[] = [
  {
    status: 200,
    codigo: 'OK',
    quando: 'Evento aceito e gravado (inclusive duplicado ou ignorado pelo motor).',
    oQueFazer: 'Confira automacao.status e paradas na resposta. Não é preciso reenviar.',
  },
  {
    status: 400,
    codigo: 'JSON_INVALIDO',
    quando: 'O corpo enviado não pôde ser lido como JSON.',
    oQueFazer: 'Corrija a formatação do JSON antes de enviar de novo.',
  },
  {
    status: 401,
    codigo: 'NAO_AUTORIZADO',
    quando: 'Chave ausente, inválida, revogada, de outra empresa ou endereço errado.',
    oQueFazer: 'Confira o cabeçalho Authorization: Bearer e o endereço. Se perdeu a chave, gere outra.',
  },
  {
    status: 403,
    codigo: 'EMPRESA_FORA_DO_MOTOR',
    quando: 'Esta empresa está fora do motor de automações por decisão fixa.',
    oQueFazer: 'A API de eventos não está disponível para esta empresa.',
  },
  {
    status: 413,
    codigo: 'CORPO_GRANDE',
    quando: `O corpo passou do máximo permitido de ${MAX_BODY_KB} KB.`,
    oQueFazer: `Reduza o tamanho do JSON para ficar abaixo de ${MAX_BODY_KB} KB.`,
  },
  {
    status: 415,
    codigo: 'TIPO_CONTEUDO_INVALIDO',
    quando: 'O cabeçalho Content-Type não é application/json.',
    oQueFazer: 'Envie o cabeçalho Content-Type: application/json.',
  },
  {
    status: 422,
    codigo: 'DADOS_INVALIDOS',
    quando: 'Faltou campo obrigatório, algum valor veio inválido ou existe campo desconhecido.',
    oQueFazer: 'Leia a lista campos na resposta, corrija o corpo e envie de novo (nada foi gravado).',
  },
  {
    status: 429,
    codigo: 'LIMITE_EXCEDIDO',
    quando: `Passou do limite de ${RATE_LIMIT_PER_MINUTE} chamadas por minuto com a mesma chave.`,
    oQueFazer: 'Aguarde o tempo indicado em Retry-After (60 segundos) e reenvie o mesmo corpo.',
  },
  {
    status: 500,
    codigo: 'ERRO_INTERNO',
    quando: 'Falha temporária no servidor ao concluir o evento.',
    oQueFazer: 'Reenvie o mesmo corpo. A rota é idempotente e não envia mensagem em dobro.',
  },
]

export function buildEndpoint(baseUrl: string, slug: string): string {
  const cleanBase = baseUrl.trim().replace(/\/+$/, '')
  const cleanSlug = slug.trim().replace(/^\/+/, '')
  return `${cleanBase}${ENDPOINT_PATH}${cleanSlug}`
}

export function getEventDoc(evento: ApiEventName): EventDocItem {
  return EVENT_DOCS.find(item => item.evento === evento) ?? EVENT_DOCS[0]
}

export function buildCurlExample(baseUrl: string, slug: string, evento: ApiEventName): string {
  const doc = getEventDoc(evento)
  const url = buildEndpoint(baseUrl, slug)
  const body = JSON.stringify(doc.exemplo, null, 2)

  return [
    `curl -X POST "${url}" \\`,
    `  -H "Authorization: Bearer ${PLACEHOLDER_TOKEN}" \\`,
    '  -H "Content-Type: application/json" \\',
    `  -d '${body}'`,
  ].join('\n')
}
