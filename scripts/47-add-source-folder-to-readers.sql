-- Attachments Reader, Old Received and Old Releases: the folder each file was uploaded from.
--
-- Filled when the user uploads a whole folder (Choose a folder, or drags a folder in): the path
-- inside the picked folder, e.g. 'Old Received 2020/Deca Homes'. Files inside a ZIP keep the
-- ZIP's inner folder, e.g. 'Batch 3/october.zip/OCT'. Browsers never reveal the full path on the
-- computer, and files picked one by one have no folder (NULL).
--
-- Safe to run more than once. Run in the Supabase SQL Editor.

DO $$
DECLARE
  t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['sales_attachment_readings', 'old_received_records', 'old_release_records'] LOOP
    IF to_regclass('public.' || t) IS NULL THEN
      RAISE NOTICE 'Skipping %, table not found', t;
      CONTINUE;
    END IF;
    EXECUTE format('ALTER TABLE public.%I ADD COLUMN IF NOT EXISTS source_folder TEXT', t);
    EXECUTE format('COMMENT ON COLUMN public.%I.source_folder IS %L', t,
      'Folder the file was uploaded from, relative to the folder the user picked (e.g. Old Received 2020/Deca Homes); ZIP contents show as batch.zip/inner-folder. NULL when files were picked one by one.');
  END LOOP;
END
$$;

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';
