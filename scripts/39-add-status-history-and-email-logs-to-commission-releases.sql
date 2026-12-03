-- Add Release Status, Status Change History, and Sent Email History to commission_releases
ALTER TABLE public.commission_releases
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'for_invoice_issuance',
  ADD COLUMN IF NOT EXISTS status_history JSONB NOT NULL DEFAULT '[]'::jsonb,
  ADD COLUMN IF NOT EXISTS email_history JSONB NOT NULL DEFAULT '[]'::jsonb;
