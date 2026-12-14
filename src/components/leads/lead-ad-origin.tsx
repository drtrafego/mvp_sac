import { FileImage, Layers, Megaphone } from 'lucide-react'
import type { LeadAdOrigin } from '@/lib/lead-origin-details'

const FIELDS = [
  { key: 'campaign', label: 'Campanha', Icon: Megaphone },
  { key: 'adset', label: 'Conjunto', Icon: Layers },
  { key: 'ad', label: 'Anúncio', Icon: FileImage },
] as const

export function LeadAdOriginLines({ origin }: { origin?: LeadAdOrigin | null }) {
  if (!origin) return null
  return (
    <dl className="min-w-0 space-y-0.5 text-micro text-fg-subtle">
      {FIELDS.map(({ key, label, Icon }) => {
        const value = origin[key]
        if (!value) return null
        return (
          <div key={key} className="flex min-w-0 items-center gap-1">
            <dt className="flex shrink-0 items-center gap-1 font-medium">
              <Icon size={11} aria-hidden="true" />
              {label}
            </dt>
            <dd className="min-w-0 truncate" title={value}>{value}</dd>
          </div>
        )
      })}
    </dl>
  )
}
