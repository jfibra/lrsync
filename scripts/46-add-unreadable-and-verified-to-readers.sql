-- Attachments Reader, Old Received and Old Releases
--
-- 1. "unreadable" status: the AI could not read the file (too blurry, faint, dark, cut off or blank),
--    returned nothing usable, or failed on repeated tries. Unreadable files are skipped by
--    "Re-read all" and by the automatic recovery of interrupted readings, so the AI does not keep
--    reading them. A person can still click Re-read on one file.
-- 2. ai_attempts: how many times the AI has been asked to read the file.
-- 3. Verified tag: a person compared the file with what the AI read and confirmed the details.
--    Verified files are also skipped by "Re-read all".
--
-- Safe to run more than once. Run in the Supabase SQL Editor.

DO $$
DECLARE
  t TEXT;
  c TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['sales_attachment_readings', 'old_received_records', 'old_release_records'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      RAISE NOTICE 'Skipping %, table not found', t;
      CONTINUE;
    END IF;

    -- Replace the status CHECK constraint (whatever its name) with one that allows 'unreadable'
    FOR c IN
      SELECT con.conname
      FROM pg_constraint con
      JOIN pg_class rel ON rel.oid = con.conrelid
      JOIN pg_namespace n ON n.oid = rel.relnamespace
      WHERE n.nspname = 'public'
        AND rel.relname = t
        AND con.contype = 'c'
        AND pg_get_constraintdef(con.oid) ILIKE '%status%'
        AND pg_get_constraintdef(con.oid) ILIKE '%processing%'
    LOOP
      EXECUTE format('ALTER TABLE public.%I DROP CONSTRAINT %I', t, c);
    END LOOP;
    EXECUTE format(
      'ALTER TABLE public.%I ADD CONSTRAINT %I CHECK (status IN (''processing'', ''completed'', ''failed'', ''unreadable''))',
      t, t || '_status_check'
    );

    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS ai_attempts INTEGER NOT NULL DEFAULT 0', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS unreadable_reason TEXT', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS is_verified BOOLEAN NOT NULL DEFAULT false', t);
    EXECUTE format(
      'ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS verified_by UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL',
      t
    );
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS verified_by_name TEXT', t);
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ', t);

    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON public.%I (is_verified) WHERE is_deleted = false',
      'idx_' || t || '_verified', t
    );

    EXECUTE format('COMMENT ON COLUMN public.%I.ai_attempts IS %L', t,
      'How many times the AI has been asked to read this file.');
    EXECUTE format('COMMENT ON COLUMN public.%I.unreadable_reason IS %L', t,
      'Why the file was tagged unreadable (status = unreadable): too blurry/faint/cut off, nothing usable read, or repeated AI failures.');
    EXECUTE format('COMMENT ON COLUMN public.%I.is_verified IS %L', t,
      'true when a person checked the file against the AI reading and confirmed the details are correct.');
    EXECUTE format('COMMENT ON COLUMN public.%I.verified_by IS %L', t, 'user_profiles.id of the person who verified the file.');
    EXECUTE format('COMMENT ON COLUMN public.%I.verified_by_name IS %L', t, 'Name of the person who verified the file.');
    EXECUTE format('COMMENT ON COLUMN public.%I.verified_at IS %L', t, 'When the file was verified.');

    -- Files already read once count as one attempt, so one more failure tags them unreadable
    EXECUTE format('UPDATE public.%I SET ai_attempts = 1 WHERE ai_attempts = 0 AND status <> ''processing''', t);

    -- Files the AI "read" without getting anything (no type, no summary) are unreadable
    EXECUTE format(
      'UPDATE public.%I
          SET status = ''unreadable'',
              unreadable_reason = COALESCE(unreadable_reason, ''The AI could not read any details from this file.'')
        WHERE status = ''completed''
          AND document_type IS NULL
          AND (ai_summary IS NULL OR btrim(ai_summary) = '''')',
      t
    );
  END LOOP;
END
$$;

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';
