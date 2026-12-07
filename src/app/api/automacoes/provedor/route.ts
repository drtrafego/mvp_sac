import type { NextResponse } from 'next/server'
import { eq } from 'drizzle-orm'
import { requireCompanyRole } from '@/lib/auth'
import { db } from '@/lib/db'
import { settings } from '@/lib/db/schema'
import { automationErrorResponse, jsonNoStore } from '@/lib/automations/http'

export const dynamic = 'force-dynamic'

// Leitura leve só do provedor de WhatsApp da empresa (o diálogo de nova automação usa para decidir
// se oferece os modelos prontos). Mesma regra da validação: sem configuração, vale 'meta'.
export async function GET(): Promise<NextResponse> {
  try {
    const { company } = await requireCompanyRole('admin')
    const [row] = await db
      .select({ whatsappProvider: settings.whatsappProvider })
      .from(settings)
      .where(eq(settings.companyId, company.id))
      .limit(1)
    return jsonNoStore({ whatsappProvider: row?.whatsappProvider?.trim().toLowerCase() || 'meta' }, 200)
  } catch (error) {
    return automationErrorResponse(error, 'automacoes/provedor GET')
  }
}
