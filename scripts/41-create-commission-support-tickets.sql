-- Commission Follow-Up Support Tickets & Threaded Messages
-- Used by the Agent Commission Assistant Chatbot & Accounting Support Desk

CREATE TABLE IF NOT EXISTS public.commission_support_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_number TEXT UNIQUE NOT NULL,
  agent_memberid TEXT,
  agent_name TEXT NOT NULL,
  agent_email TEXT NOT NULL,
  agent_photo_url TEXT,
  lrsalesid TEXT,
  client_name TEXT,
  developer_name TEXT,
  reservation_date TEXT,
  sale_amount NUMERIC,
  subject TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'waiting_agent', 'resolved', 'closed')),
  priority TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('normal', 'high')),
  last_message_preview TEXT,
  last_sender_role TEXT DEFAULT 'agent',
  unread_by_accounting BOOLEAN NOT NULL DEFAULT true,
  unread_by_agent BOOLEAN NOT NULL DEFAULT false,
  resolved_by TEXT,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.commission_support_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id UUID NOT NULL REFERENCES public.commission_support_tickets(id) ON DELETE CASCADE,
  sender_role TEXT NOT NULL CHECK (sender_role IN ('agent', 'accounting', 'bot')),
  sender_name TEXT NOT NULL,
  sender_email TEXT,
  message TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_commission_support_tickets_memberid
  ON public.commission_support_tickets(agent_memberid);

CREATE INDEX IF NOT EXISTS idx_commission_support_tickets_email
  ON public.commission_support_tickets(LOWER(agent_email));

CREATE INDEX IF NOT EXISTS idx_commission_support_tickets_status
  ON public.commission_support_tickets(status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_commission_support_messages_ticket_id
  ON public.commission_support_messages(ticket_id, created_at ASC);

NOTIFY pgrst, 'reload schema';
