-- Collector Uploads (Collector app -> Cheque Verification > Collector Uploads)
--
-- The simplified collector flow:
--   1. Each day the collector taps Add, picks the developer and bulk-uploads a mix of photos / PDFs
--      (sales invoices, check vouchers, checks, deposit slips, BIR 2307).
--      collector_upload_batches : one row per collector + developer + day ("the developer bulk").
--                                 The collector can keep adding files to it all day.
--      collector_upload_files   : one row per uploaded file. The AI reads each file, sorts it into a
--                                 category and saves what it found (numbers, amounts, dates, banks).
--   2. Accounting opens Cheque Verification > Collector Uploads, sees the files that are pending for
--      grouping (day by day, per developer), and groups the connected ones (invoice + check voucher +
--      check + deposit slip ...). Each group becomes one collector_transactions record, so the existing
--      Review / Verify / Convert to Sale steps work unchanged.
--
-- Safe to run more than once.

-- ---------------------------------------------------------------------------
-- Helper: is the signed-in user active accounting staff? (SECURITY DEFINER avoids RLS recursion)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.collector_uploads_is_staff()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.user_profiles p
    WHERE p.auth_user_id = auth.uid()
      AND p.role::text IN ('super_admin', 'admin', 'secretary')
      AND p.status::text = 'active'
  )
$$;

-- Active collectors (and staff) may create uploads.
CREATE OR REPLACE FUNCTION public.collector_uploads_can_upload()
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.user_profiles p
    WHERE p.auth_user_id = auth.uid()
      AND p.role::text IN ('collector', 'super_admin', 'admin', 'secretary')
      AND p.status::text = 'active'
  )
$$;

-- ---------------------------------------------------------------------------
-- BATCHES: one per collector + developer + day
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.collector_upload_batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_date DATE NOT NULL DEFAULT ((now() AT TIME ZONE 'Asia/Manila')::date),

  -- Developer (from public.taxpayer_listings where type = 'sales')
  developer_tin_id UUID REFERENCES public.taxpayer_listings(id) ON DELETE SET NULL,
  developer_name TEXT NOT NULL,
  developer_tin TEXT,

  -- Collector (filled from user_profiles when not sent)
  collector_uuid UUID DEFAULT auth.uid() REFERENCES auth.users(id) ON DELETE SET NULL,
  collector_name TEXT,
  assigned_area TEXT,

  note TEXT,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- One bulk per collector + developer + day (add more files to it instead of making another)
CREATE UNIQUE INDEX IF NOT EXISTS uq_collector_upload_batches_day
  ON public.collector_upload_batches (
    collector_uuid,
    COALESCE(developer_tin_id::text, lower(btrim(developer_name))),
    batch_date
  )
  WHERE is_deleted = FALSE;

CREATE INDEX IF NOT EXISTS idx_collector_upload_batches_date
  ON public.collector_upload_batches (batch_date DESC) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_collector_upload_batches_collector
  ON public.collector_upload_batches (collector_uuid, batch_date DESC);

COMMENT ON TABLE public.collector_upload_batches IS
  'Collector app: one bulk upload per collector + developer + day. Files are in collector_upload_files.';
COMMENT ON COLUMN public.collector_upload_batches.batch_date IS 'Philippine (Asia/Manila) calendar day of the bulk';

-- ---------------------------------------------------------------------------
-- FILES: one per uploaded file, read by AI
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.collector_upload_files (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL REFERENCES public.collector_upload_batches(id) ON DELETE CASCADE,

  -- Copied from the batch by trigger (so lists and filters need no join)
  batch_date DATE,
  developer_tin_id UUID,
  developer_name TEXT,
  collector_uuid UUID DEFAULT auth.uid(),
  collector_name TEXT,
  assigned_area TEXT,

  -- Stored file
  file_name TEXT NOT NULL,
  file_url TEXT NOT NULL,
  mime_type TEXT,
  file_kind TEXT NOT NULL DEFAULT 'image' CHECK (file_kind IN ('image', 'pdf')),
  original_size_bytes BIGINT,
  stored_size_bytes BIGINT,
  page_count INTEGER,

  -- Capture details from the collector's phone (optional)
  captured_at TIMESTAMPTZ,
  device_used TEXT,
  latitude DOUBLE PRECISION,
  longitude DOUBLE PRECISION,
  gps_accuracy DOUBLE PRECISION,

  -- AI reading
  status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'completed', 'failed', 'unreadable')),
  ai_attempts INTEGER NOT NULL DEFAULT 0,
  unreadable_reason TEXT,
  doc_category TEXT CHECK (
    doc_category IS NULL OR doc_category IN ('invoice', 'check_voucher', 'cheque', 'deposit_slip', 'doc_2307', 'other')
  ),
  category_source TEXT CHECK (category_source IS NULL OR category_source IN ('ai', 'manual', 'collector')),
  document_type TEXT,
  documents_found JSONB NOT NULL DEFAULT '[]'::jsonb,
  document_date DATE,
  reference_number TEXT,
  invoice_number TEXT,
  voucher_number TEXT,
  check_number TEXT,
  check_bank TEXT,
  check_date DATE,
  check_amount NUMERIC(15, 2),
  payor_name TEXT,
  payor_tin TEXT,
  gross_amount NUMERIC(15, 2),
  vat_amount NUMERIC(15, 2),
  withholding_tax NUMERIC(15, 2),
  net_amount NUMERIC(15, 2),
  amount NUMERIC(15, 2),
  deposit_bank TEXT,
  deposit_account_name TEXT,
  deposit_account_number TEXT,
  deposit_date DATE,
  deposit_amount NUMERIC(15, 2),
  deposit_reference TEXT,
  buyer_name TEXT,
  project_name TEXT,
  unit TEXT,
  agent_name TEXT,
  particulars TEXT,
  related_numbers JSONB NOT NULL DEFAULT '[]'::jsonb,
  line_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  key_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  raw_text TEXT,
  ai_summary TEXT,
  ai_extracted JSONB,
  ai_model TEXT,
  ai_error TEXT,
  reader_version INTEGER,
  analyzed_at TIMESTAMPTZ,

  -- Grouping by accounting: the Cheque Verification record this file belongs to
  group_id UUID REFERENCES public.collector_transactions(id) ON DELETE SET NULL,
  grouped_at TIMESTAMPTZ,
  grouped_by_uuid UUID,
  grouped_by_name TEXT,

  -- Audit
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  deleted_at TIMESTAMPTZ,
  deleted_by_name TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_collector_upload_files_batch ON public.collector_upload_files (batch_id);
CREATE INDEX IF NOT EXISTS idx_collector_upload_files_date
  ON public.collector_upload_files (batch_date DESC, created_at) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_collector_upload_files_pending
  ON public.collector_upload_files (batch_date DESC) WHERE is_deleted = FALSE AND group_id IS NULL;
CREATE INDEX IF NOT EXISTS idx_collector_upload_files_group ON public.collector_upload_files (group_id);
CREATE INDEX IF NOT EXISTS idx_collector_upload_files_collector
  ON public.collector_upload_files (collector_uuid, batch_date DESC);
CREATE INDEX IF NOT EXISTS idx_collector_upload_files_developer ON public.collector_upload_files (developer_tin_id);
CREATE INDEX IF NOT EXISTS idx_collector_upload_files_status ON public.collector_upload_files (status) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_collector_upload_files_area ON public.collector_upload_files (assigned_area);

COMMENT ON TABLE public.collector_upload_files IS
  'Collector app: one row per uploaded file (invoice, check voucher, check, deposit slip, BIR 2307), read by AI. group_id links it to the collector_transactions record accounting grouped it into; NULL = pending for grouping.';
COMMENT ON COLUMN public.collector_upload_files.doc_category IS 'invoice | check_voucher | cheque | deposit_slip | doc_2307 | other (NULL until read)';
COMMENT ON COLUMN public.collector_upload_files.category_source IS 'Who set doc_category: ai, manual (accounting) or collector. The AI never overwrites manual / collector.';
COMMENT ON COLUMN public.collector_upload_files.amount IS 'The main money amount of the document (invoice total, voucher net / check amount, deposit total, 2307 tax withheld)';
COMMENT ON COLUMN public.collector_upload_files.related_numbers IS 'Other document numbers seen on the file, as [{label, value}] (e.g. invoice numbers listed on a voucher)';
COMMENT ON COLUMN public.collector_upload_files.group_id IS 'collector_transactions record this file was grouped into by accounting; NULL = pending for grouping';

-- ---------------------------------------------------------------------------
-- Triggers
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.collector_uploads_touch_updated_at()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_collector_upload_batches_updated_at ON public.collector_upload_batches;
CREATE TRIGGER trg_collector_upload_batches_updated_at
  BEFORE UPDATE ON public.collector_upload_batches
  FOR EACH ROW EXECUTE FUNCTION public.collector_uploads_touch_updated_at();

DROP TRIGGER IF EXISTS trg_collector_upload_files_updated_at ON public.collector_upload_files;
CREATE TRIGGER trg_collector_upload_files_updated_at
  BEFORE UPDATE ON public.collector_upload_files
  FOR EACH ROW EXECUTE FUNCTION public.collector_uploads_touch_updated_at();

-- New batch: fill the collector's name and area from their profile when not sent
CREATE OR REPLACE FUNCTION public.collector_upload_batches_fill_collector()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  prof RECORD;
BEGIN
  IF NEW.collector_uuid IS NULL THEN
    NEW.collector_uuid := auth.uid();
  END IF;
  IF NEW.collector_uuid IS NOT NULL
     AND (NEW.collector_name IS NULL OR btrim(NEW.collector_name) = ''
          OR NEW.assigned_area IS NULL OR btrim(NEW.assigned_area) = '') THEN
    BEGIN
      SELECT p.full_name, p.first_name, p.last_name, p.email, p.assigned_area
        INTO prof
        FROM public.user_profiles p
       WHERE p.auth_user_id = NEW.collector_uuid
       LIMIT 1;
      IF FOUND THEN
        IF NEW.collector_name IS NULL OR btrim(NEW.collector_name) = '' THEN
          NEW.collector_name := COALESCE(
            NULLIF(btrim(prof.full_name), ''),
            NULLIF(btrim(concat_ws(' ', prof.first_name, prof.last_name)), ''),
            prof.email
          );
        END IF;
        IF NEW.assigned_area IS NULL OR btrim(NEW.assigned_area) = '' THEN
          NEW.assigned_area := NULLIF(btrim(prof.assigned_area), '');
        END IF;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      -- never block an upload because the profile lookup failed
      NULL;
    END;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_collector_upload_batches_fill_collector ON public.collector_upload_batches;
CREATE TRIGGER trg_collector_upload_batches_fill_collector
  BEFORE INSERT ON public.collector_upload_batches
  FOR EACH ROW EXECUTE FUNCTION public.collector_upload_batches_fill_collector();

-- New file (or moved to another batch): copy the batch's day, developer, collector and area
CREATE OR REPLACE FUNCTION public.collector_upload_files_fill_from_batch()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  b RECORD;
BEGIN
  SELECT batch_date, developer_tin_id, developer_name, collector_uuid, collector_name, assigned_area
    INTO b
    FROM public.collector_upload_batches
   WHERE id = NEW.batch_id;
  IF FOUND THEN
    NEW.batch_date := b.batch_date;
    NEW.developer_tin_id := b.developer_tin_id;
    NEW.developer_name := b.developer_name;
    NEW.collector_uuid := b.collector_uuid;
    NEW.collector_name := b.collector_name;
    NEW.assigned_area := b.assigned_area;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_collector_upload_files_fill_from_batch ON public.collector_upload_files;
CREATE TRIGGER trg_collector_upload_files_fill_from_batch
  BEFORE INSERT OR UPDATE OF batch_id ON public.collector_upload_files
  FOR EACH ROW EXECUTE FUNCTION public.collector_upload_files_fill_from_batch();

-- Batch changed (e.g. the collector picked the wrong developer): update its files that are not grouped yet
CREATE OR REPLACE FUNCTION public.collector_upload_batches_sync_files()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.batch_date IS DISTINCT FROM OLD.batch_date
     OR NEW.developer_tin_id IS DISTINCT FROM OLD.developer_tin_id
     OR NEW.developer_name IS DISTINCT FROM OLD.developer_name
     OR NEW.collector_name IS DISTINCT FROM OLD.collector_name
     OR NEW.assigned_area IS DISTINCT FROM OLD.assigned_area THEN
    UPDATE public.collector_upload_files
       SET batch_date = NEW.batch_date,
           developer_tin_id = NEW.developer_tin_id,
           developer_name = NEW.developer_name,
           collector_name = NEW.collector_name,
           assigned_area = NEW.assigned_area
     WHERE batch_id = NEW.id
       AND group_id IS NULL;
  END IF;
  IF NEW.is_deleted AND NOT OLD.is_deleted THEN
    UPDATE public.collector_upload_files
       SET is_deleted = TRUE, deleted_at = now()
     WHERE batch_id = NEW.id
       AND group_id IS NULL
       AND is_deleted = FALSE;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_collector_upload_batches_sync_files ON public.collector_upload_batches;
CREATE TRIGGER trg_collector_upload_batches_sync_files
  AFTER UPDATE ON public.collector_upload_batches
  FOR EACH ROW EXECUTE FUNCTION public.collector_upload_batches_sync_files();

-- A Cheque Verification record deleted by accounting: its files go back to "pending for grouping"
CREATE OR REPLACE FUNCTION public.collector_transactions_release_upload_files()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
  IF NEW.is_deleted AND NOT COALESCE(OLD.is_deleted, FALSE) THEN
    UPDATE public.collector_upload_files
       SET group_id = NULL, grouped_at = NULL, grouped_by_uuid = NULL, grouped_by_name = NULL
     WHERE group_id = NEW.id;
  END IF;
  RETURN NEW;
EXCEPTION WHEN OTHERS THEN
  -- never block the delete itself
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_collector_transactions_release_upload_files ON public.collector_transactions;
CREATE TRIGGER trg_collector_transactions_release_upload_files
  AFTER UPDATE OF is_deleted ON public.collector_transactions
  FOR EACH ROW EXECUTE FUNCTION public.collector_transactions_release_upload_files();

-- ---------------------------------------------------------------------------
-- Row Level Security
--   Accounting staff (super_admin / admin / secretary, active): everything.
--   Collectors: their own batches and files. Files can be changed only while not grouped,
--   and a collector can never group a file (group_id stays NULL).
-- ---------------------------------------------------------------------------
ALTER TABLE public.collector_upload_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.collector_upload_files ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Staff manage collector upload batches" ON public.collector_upload_batches;
CREATE POLICY "Staff manage collector upload batches"
  ON public.collector_upload_batches FOR ALL TO authenticated
  USING (public.collector_uploads_is_staff())
  WITH CHECK (public.collector_uploads_is_staff());

DROP POLICY IF EXISTS "Collectors read own upload batches" ON public.collector_upload_batches;
CREATE POLICY "Collectors read own upload batches"
  ON public.collector_upload_batches FOR SELECT TO authenticated
  USING (collector_uuid = auth.uid());

DROP POLICY IF EXISTS "Collectors create own upload batches" ON public.collector_upload_batches;
CREATE POLICY "Collectors create own upload batches"
  ON public.collector_upload_batches FOR INSERT TO authenticated
  WITH CHECK (collector_uuid = auth.uid() AND public.collector_uploads_can_upload());

DROP POLICY IF EXISTS "Collectors update own upload batches" ON public.collector_upload_batches;
CREATE POLICY "Collectors update own upload batches"
  ON public.collector_upload_batches FOR UPDATE TO authenticated
  USING (collector_uuid = auth.uid())
  WITH CHECK (collector_uuid = auth.uid());

DROP POLICY IF EXISTS "Staff manage collector upload files" ON public.collector_upload_files;
CREATE POLICY "Staff manage collector upload files"
  ON public.collector_upload_files FOR ALL TO authenticated
  USING (public.collector_uploads_is_staff())
  WITH CHECK (public.collector_uploads_is_staff());

DROP POLICY IF EXISTS "Collectors read own upload files" ON public.collector_upload_files;
CREATE POLICY "Collectors read own upload files"
  ON public.collector_upload_files FOR SELECT TO authenticated
  USING (collector_uuid = auth.uid());

DROP POLICY IF EXISTS "Collectors add files to own batches" ON public.collector_upload_files;
CREATE POLICY "Collectors add files to own batches"
  ON public.collector_upload_files FOR INSERT TO authenticated
  WITH CHECK (collector_uuid = auth.uid() AND group_id IS NULL AND public.collector_uploads_can_upload());

DROP POLICY IF EXISTS "Collectors update own pending files" ON public.collector_upload_files;
CREATE POLICY "Collectors update own pending files"
  ON public.collector_upload_files FOR UPDATE TO authenticated
  USING (collector_uuid = auth.uid() AND group_id IS NULL)
  WITH CHECK (collector_uuid = auth.uid() AND group_id IS NULL);

-- ---------------------------------------------------------------------------
-- Live updates (Supabase Realtime), when the publication exists
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_publication WHERE pubname = 'supabase_realtime') THEN
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'collector_upload_files'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.collector_upload_files;
    END IF;
    IF NOT EXISTS (
      SELECT 1 FROM pg_publication_tables
      WHERE pubname = 'supabase_realtime' AND schemaname = 'public' AND tablename = 'collector_upload_batches'
    ) THEN
      ALTER PUBLICATION supabase_realtime ADD TABLE public.collector_upload_batches;
    END IF;
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'Realtime publication not changed: %', SQLERRM;
END
$$;

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';

-- Check: both tables exist (expect 2 rows)
SELECT table_name
  FROM information_schema.tables
 WHERE table_schema = 'public'
   AND table_name IN ('collector_upload_batches', 'collector_upload_files')
 ORDER BY table_name;
