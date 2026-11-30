/**
 * Renderiza texto de resposta em HTML de e-mail sem interpretar HTML vindo da IA.
 *
 * Uma linha em branco separa parágrafos; uma quebra simples permanece dentro do
 * mesmo parágrafo. Isso mantém a versão text/plain como fonte de verdade e dá
 * espaçamento real aos clientes de e-mail que não tratam uma sequência de <br/>
 * como margem entre blocos.
 */
export function formatEmailHtml(content: string): string {
  const normalized = content.replace(/\r\n?/g, '\n').trim()
  if (!normalized) return ''

  const escapeHtml = (value: string) => value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

  return normalized
    .split(/\n[ \t]*\n+/)
    .map(paragraph => `<p style="margin:0 0 16px;">${escapeHtml(paragraph).replace(/\n/g, '<br />')}</p>`)
    .join('\n')
}
