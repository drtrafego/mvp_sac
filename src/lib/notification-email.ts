import { z } from 'zod'

const emailAddress = z.string().max(254).email()

export function parseNotificationEmail(value: unknown): string | null | undefined {
  if (value === undefined) return undefined
  if (value === null || (typeof value === 'string' && !value.trim())) return null
  if (typeof value !== 'string') throw new Error('Informe os e-mails de aviso como texto.')

  const emails = value.split(',').map(email => email.trim())
  if (emails.length > 5) throw new Error('Informe até 5 e-mails de aviso separados por vírgula.')
  if (emails.some(email => !emailAddress.safeParse(email).success)) {
    throw new Error('Informe e-mails de aviso válidos, separados por vírgula.')
  }

  return emails.join(', ')
}
