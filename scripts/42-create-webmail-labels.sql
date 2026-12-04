-- Gmail-style Custom Labels & Email Tagging for Hostinger Webmail
-- Scoped per user_uuid so each accounting user can organize and filter their emails

CREATE TABLE IF NOT EXISTS public.webmail_labels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_uuid UUID NOT NULL,
  name TEXT NOT NULL,
  color TEXT NOT NULL DEFAULT 'blue',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS public.webmail_message_labels (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_uuid UUID NOT NULL,
  folder TEXT NOT NULL,
  uid BIGINT NOT NULL,
  label_id UUID NOT NULL REFERENCES public.webmail_labels(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (user_uuid, folder, uid, label_id)
);

CREATE INDEX IF NOT EXISTS idx_webmail_labels_user
  ON public.webmail_labels(user_uuid, created_at ASC);

CREATE INDEX IF NOT EXISTS idx_webmail_message_labels_user_folder
  ON public.webmail_message_labels(user_uuid, folder, uid);

NOTIFY pgrst, 'reload schema';
