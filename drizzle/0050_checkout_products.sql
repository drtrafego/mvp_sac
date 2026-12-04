-- Migration 0050: catálogo de produtos de checkout (aba "Automações de venda", fatia 1)
-- Só cria tabela nova. Não altera nem apaga dado existente. Também é criada em ensureSchema().
CREATE TABLE IF NOT EXISTS checkout_products (
  id SERIAL PRIMARY KEY,
  company_id INTEGER NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,
  external_id TEXT NOT NULL,
  name TEXT,
  variables JSONB NOT NULL DEFAULT '{}'::jsonb,
  first_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMP NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS checkout_products_company_platform_external_unique
  ON checkout_products (company_id, platform, external_id);
