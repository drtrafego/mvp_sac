import { sql, type SQLWrapper } from 'drizzle-orm'

function arrayPayloadPath(payload: SQLWrapper, key: string) {
  return sql`(
    SELECT ARRAY[(ordinality - 1)::text, CAST(${key} AS text)]
      FROM jsonb_array_elements(${payload}) WITH ORDINALITY AS elements(item, ordinality)
     WHERE jsonb_typeof(item) = 'object' AND item ? CAST(${key} AS text)
     ORDER BY ordinality DESC
     LIMIT 1
  )`
}

export function storedPayloadField(payload: SQLWrapper, key: string) {
  return sql`(CASE WHEN jsonb_typeof(${payload}) = 'array'
    THEN ${payload} #> ${arrayPayloadPath(payload, key)}
    ELSE ${payload}->CAST(${key} AS text)
  END)`
}

export function storedAdReferral(payload: SQLWrapper) {
  return storedPayloadField(payload, 'referral')
}

export function nonBlankText(value: SQLWrapper) {
  return sql`NULLIF(btrim(${value}), '')`
}

export function fillBlankText(column: SQLWrapper, incoming: SQLWrapper) {
  return sql`CASE WHEN ${nonBlankText(column)} IS NULL AND ${nonBlankText(incoming)} IS NOT NULL
    THEN ${incoming} ELSE ${column} END`
}

export function referralSourceId(referral: SQLWrapper) {
  return nonBlankText(sql`(${referral}->>'source_id')`)
}

export function referralClickUrl(referral: SQLWrapper) {
  // O campo legado precede a captura de source_url quando ambos estão gravados.
  return sql<string | null>`COALESCE(
    ${nonBlankText(sql`(${referral}->>'url')`)},
    ${nonBlankText(sql`(${referral}->>'source_url')`)}
  )`
}

export function legacyReferralAdId(referral: SQLWrapper) {
  return nonBlankText(sql`(${referral}->>'anuncio_id')`)
}

export function storedReferralAdId(referral: SQLWrapper) {
  return sql`(CASE WHEN NOT (${referral} ? 'source_type') OR ${referral}->>'source_type' = 'ad'
    THEN COALESCE(${referralSourceId(referral)}, ${legacyReferralAdId(referral)})
  END)`
}

export function blankReferral(referral: SQLWrapper) {
  return sql`(${referral} IS NULL OR ${referral} IN ('null'::jsonb, '{}'::jsonb) OR (
    jsonb_typeof(${referral}) = 'string' AND ${nonBlankText(sql`(${referral} #>> '{}')`)} IS NULL
  ))`
}

export function fillAdReferralBlanks(prior: SQLWrapper, incoming: SQLWrapper) {
  const existing = sql`(CASE WHEN jsonb_typeof(${prior}) = 'object' THEN ${prior} ELSE '{}'::jsonb END)`
  return sql`(${existing} || COALESCE((
    SELECT jsonb_object_agg(key, value)
      FROM jsonb_each(${incoming})
     WHERE value <> 'null'::jsonb
       AND (jsonb_typeof(value) <> 'string' OR NULLIF(btrim(value #>> '{}'), '') IS NOT NULL)
       AND (${existing}->key IS NULL OR ${existing}->key = 'null'::jsonb
         OR (jsonb_typeof(${existing}->key) = 'string' AND NULLIF(btrim(${existing}->>key), '') IS NULL))
  ), '{}'::jsonb))`
}

// Em arrays legados, mantém os itens e a ordem. Em objetos, só a chave indicada muda.
function withPayloadField(payload: SQLWrapper, key: 'referral' | 'referral_history', value: SQLWrapper) {
  const entry = sql`jsonb_build_object(CAST(${key} AS text), ${value})`
  return sql`CASE
    WHEN jsonb_typeof(${payload}) = 'array' THEN COALESCE(
      jsonb_set(${payload}, ${arrayPayloadPath(payload, key)}, ${value}),
      ${payload} || jsonb_build_array(${entry})
    )
    WHEN jsonb_typeof(${payload}) = 'object' THEN ${payload} || ${entry}
    WHEN ${payload} IS NULL OR ${payload} = 'null'::jsonb THEN ${entry}
    ELSE jsonb_build_object('original_payload', ${payload}) || ${entry}
  END`
}

export function withStoredAdReferral(payload: SQLWrapper, referral: SQLWrapper) {
  return withPayloadField(payload, 'referral', referral)
}

export function withReferralHistory(payload: SQLWrapper, entry: SQLWrapper, messageId: string | null) {
  const prior = storedPayloadField(payload, 'referral_history')
  const history = sql`jsonb_path_query_array(
    jsonb_build_array(${entry})
    || CASE WHEN jsonb_typeof(${prior}) = 'array' THEN ${prior} ELSE '[]'::jsonb END,
    '$[0 to 2]'
  )`
  return sql`CASE WHEN ${prior} @> jsonb_build_array(jsonb_build_object('message_id', CAST(${messageId} AS text)))
    AND CAST(${messageId} AS text) IS NOT NULL
    THEN ${payload} ELSE ${withPayloadField(payload, 'referral_history', history)} END`
}
