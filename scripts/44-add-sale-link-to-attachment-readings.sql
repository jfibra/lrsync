-- Sales > Attachments Reader: link each read attachment to an agent's LR sale.
-- Filled automatically after the AI reading (buyer name + unit + developer + TCP are matched
-- against the LR "search-sales-report" API), or confirmed manually from the candidates.

ALTER TABLE public.sales_attachment_readings
  ADD COLUMN IF NOT EXISTS sale_match_status TEXT
    CHECK (sale_match_status IN ('matched', 'possible', 'not_found', 'no_buyer', 'error')),
  ADD COLUMN IF NOT EXISTS sale_match_method TEXT
    CHECK (sale_match_method IN ('auto', 'manual')),
  ADD COLUMN IF NOT EXISTS sale_match_score NUMERIC(5, 2),
  ADD COLUMN IF NOT EXISTS sale_match_note TEXT,
  ADD COLUMN IF NOT EXISTS sale_match_candidates JSONB,
  ADD COLUMN IF NOT EXISTS sale_matched_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS lr_sales_id TEXT,
  ADD COLUMN IF NOT EXISTS lr_agent_id TEXT,
  ADD COLUMN IF NOT EXISTS lr_agent_name TEXT,
  ADD COLUMN IF NOT EXISTS lr_client_name TEXT,
  ADD COLUMN IF NOT EXISTS lr_developer TEXT,
  ADD COLUMN IF NOT EXISTS lr_project TEXT,
  ADD COLUMN IF NOT EXISTS lr_unit TEXT,
  ADD COLUMN IF NOT EXISTS lr_tcp NUMERIC(15, 2),
  ADD COLUMN IF NOT EXISTS lr_reservation_date DATE,
  ADD COLUMN IF NOT EXISTS lr_sale_status TEXT;

CREATE INDEX IF NOT EXISTS idx_sales_attachment_readings_lr_sales_id
  ON public.sales_attachment_readings (lr_sales_id);

CREATE INDEX IF NOT EXISTS idx_sales_attachment_readings_sale_match_status
  ON public.sales_attachment_readings (sale_match_status);

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';
