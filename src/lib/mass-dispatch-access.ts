export interface MassDispatchMetaConfig {
  whatsappProvider?: string | null
  metaWabaId?: string | null
  metaPhoneNumberId?: string | null
  metaAccessToken?: string | null
}

/**
 * A shared import endpoint also accepts ordinary lead imports. Only these
 * fields indicate that the caller is attempting to create a mass-dispatch
 * batch, so the route can preserve the ordinary member import path while
 * guarding every batch-intent path server-side.
 */
export function hasMassDispatchIntent(input: Record<string, unknown>, searchParams?: URLSearchParams): boolean {
  return Boolean(
    input.createMassDispatch
    || input.massDispatch
    || input.triggerMassDispatch
    || input.massDispatchTemplate
    || searchParams?.get('massDispatch') === 'true'
    || searchParams?.get('mode') === 'batch',
  )
}

/** Only a boolean leaves the server; credential values never reach the UI. */
export function hasMetaMassDispatchConfig(config: MassDispatchMetaConfig | null | undefined): boolean {
  return Boolean(
    config
    && (config.whatsappProvider ?? 'meta') === 'meta'
    && config.metaWabaId
    && config.metaPhoneNumberId
    && config.metaAccessToken,
  )
}
