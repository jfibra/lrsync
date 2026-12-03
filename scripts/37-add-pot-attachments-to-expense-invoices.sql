-- Add categorized post-approval Proof of Transfer (POT) & supporting attachments to expense_request_invoices
ALTER TABLE public.expense_request_invoices
  ADD COLUMN IF NOT EXISTS pot_attachments JSONB NOT NULL DEFAULT '[]'::jsonb;
