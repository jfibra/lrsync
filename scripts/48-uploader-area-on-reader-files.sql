-- Attachments Reader, Old Received and Old Releases: who uploaded each file and which area it belongs to.
--
-- The pages already save the uploader (uploaded_by, uploaded_by_name, uploaded_by_role) and the
-- uploader's assigned area (assigned_area) on every new file. This script:
--   1. Fills in a missing uploader name / role / area on files already uploaded, from the
--      uploader's profile (values already saved are kept).
--   2. Adds a trigger so every new file gets the uploader and their area even if the page could
--      not send them (for example, the profile had not loaded yet). The trigger never blocks an
--      upload: if anything goes wrong it saves the file as sent.
--   3. Indexes assigned_area for the Area filter.
-- A file keeps the area it was uploaded under, even if the uploader later moves to another area.
--
-- Safe to run more than once. Run in the Supabase SQL Editor.

CREATE OR REPLACE FUNCTION public.reader_files_fill_uploader()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  p RECORD;
BEGIN
  BEGIN
    IF NEW.uploaded_by IS NULL AND auth.uid() IS NOT NULL THEN
      SELECT up.id INTO NEW.uploaded_by
      FROM public.user_profiles up
      WHERE up.auth_user_id = auth.uid()
      LIMIT 1;
    END IF;

    IF NEW.uploaded_by IS NOT NULL THEN
      SELECT up.full_name, up.first_name, up.last_name, up.email, up.role::text AS role, up.assigned_area
      INTO p
      FROM public.user_profiles up
      WHERE up.id = NEW.uploaded_by;

      IF FOUND THEN
        NEW.uploaded_by_name := COALESCE(
          NULLIF(btrim(NEW.uploaded_by_name), ''),
          NULLIF(btrim(p.full_name), ''),
          NULLIF(btrim(concat_ws(' ', p.first_name, p.last_name)), ''),
          p.email
        );
        NEW.uploaded_by_role := COALESCE(NULLIF(btrim(NEW.uploaded_by_role), ''), p.role);
        NEW.assigned_area := COALESCE(NULLIF(btrim(NEW.assigned_area), ''), NULLIF(btrim(p.assigned_area), ''));
      END IF;
    END IF;
  EXCEPTION WHEN OTHERS THEN
    RAISE WARNING 'reader_files_fill_uploader: %', SQLERRM;
  END;
  RETURN NEW;
END;
$$;

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['sales_attachment_readings', 'old_received_records', 'old_release_records'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      RAISE NOTICE 'Skipping %, table not found', t;
      CONTINUE;
    END IF;

    -- 1. Fill in what is missing on existing files
    EXECUTE format(
      $sql$
      UPDATE public.%I r SET
        uploaded_by_name = COALESCE(
          NULLIF(btrim(r.uploaded_by_name), ''),
          NULLIF(btrim(p.full_name), ''),
          NULLIF(btrim(concat_ws(' ', p.first_name, p.last_name)), ''),
          p.email
        ),
        uploaded_by_role = COALESCE(NULLIF(btrim(r.uploaded_by_role), ''), p.role::text),
        assigned_area = COALESCE(NULLIF(btrim(r.assigned_area), ''), NULLIF(btrim(p.assigned_area), ''))
      FROM public.user_profiles p
      WHERE p.id = r.uploaded_by
        AND (
          (NULLIF(btrim(r.assigned_area), '') IS NULL AND NULLIF(btrim(p.assigned_area), '') IS NOT NULL)
          OR NULLIF(btrim(r.uploaded_by_name), '') IS NULL
          OR NULLIF(btrim(r.uploaded_by_role), '') IS NULL
        )
      $sql$,
      t
    );

    -- 2. Fill them in on every new file
    EXECUTE format('DROP TRIGGER IF EXISTS %I ON public.%I', 'trg_' || t || '_fill_uploader', t);
    EXECUTE format(
      'CREATE TRIGGER %I BEFORE INSERT ON public.%I FOR EACH ROW EXECUTE FUNCTION public.reader_files_fill_uploader()',
      'trg_' || t || '_fill_uploader',
      t
    );

    -- 3. Area filter
    EXECUTE format(
      'CREATE INDEX IF NOT EXISTS %I ON public.%I (assigned_area) WHERE is_deleted = false',
      'idx_' || t || '_area',
      t
    );
  END LOOP;
END
$$;

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';

-- Check: files per page, and how many still have no uploader or no area
-- (a file has no area when its uploader has no assigned area in their profile).
SELECT 'Attachments Reader' AS page,
       count(*) AS files,
       count(*) FILTER (WHERE uploaded_by IS NULL) AS no_uploader,
       count(*) FILTER (WHERE NULLIF(btrim(assigned_area), '') IS NULL) AS no_area
FROM public.sales_attachment_readings WHERE is_deleted = false
UNION ALL
SELECT 'Old Received', count(*),
       count(*) FILTER (WHERE uploaded_by IS NULL),
       count(*) FILTER (WHERE NULLIF(btrim(assigned_area), '') IS NULL)
FROM public.old_received_records WHERE is_deleted = false
UNION ALL
SELECT 'Old Releases', count(*),
       count(*) FILTER (WHERE uploaded_by IS NULL),
       count(*) FILTER (WHERE NULLIF(btrim(assigned_area), '') IS NULL)
FROM public.old_release_records WHERE is_deleted = false;
