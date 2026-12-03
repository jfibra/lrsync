-- Add categorized per-agent attachments to commission_agent_breakdown
ALTER TABLE public.commission_agent_breakdown
  ADD COLUMN IF NOT EXISTS attachments JSONB NOT NULL DEFAULT '[]'::jsonb;
