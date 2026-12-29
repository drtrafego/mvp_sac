-- Idempotência por mensagem, não por lead. O message_id é globalmente serial
-- no SAC, mas company_id permanece na chave como defesa de isolamento.
CREATE UNIQUE INDEX IF NOT EXISTS sac_audit_events_stuck_audio_orphan_message_unique
ON sac_audit_events (company_id, reference_id)
WHERE type = 'stuck_audio_orphan_notified'
  AND reference_type = 'whatsapp_message'
  AND reference_id IS NOT NULL;
