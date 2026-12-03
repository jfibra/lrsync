-- Add optional Team, Team Leader, and Team Leader Email fields to commission_releases
ALTER TABLE public.commission_releases
  ADD COLUMN IF NOT EXISTS team_name TEXT,
  ADD COLUMN IF NOT EXISTS team_leader_name TEXT,
  ADD COLUMN IF NOT EXISTS team_leader_email TEXT;
