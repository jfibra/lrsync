-- Sales > Attachments Reader
-- One row per uploaded attachment (image or PDF, including files extracted from a ZIP).
-- Stores the size-reduced file's S3 URL plus the AI (Perplexity Vision) reading/summary
-- of that file: buyer, developer/project, TCP, amount, broker share, etc.

CREATE TABLE IF NOT EXISTS public.sales_attachment_readings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL,

  -- File
  file_name TEXT NOT NULL,
  source_zip_name TEXT,
  file_url TEXT NOT NULL,
  mime_type TEXT,
  file_kind TEXT NOT NULL DEFAULT 'image' CHECK (file_kind IN ('image', 'pdf')),
  original_size_bytes BIGINT,
  stored_size_bytes BIGINT,
  page_count INTEGER,

  -- AI reading
  status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'completed', 'failed')),
  document_type TEXT,
  buyer_name TEXT,
  developer_name TEXT,
  project_name TEXT,
  property_details TEXT,
  agent_name TEXT,
  tcp NUMERIC(15, 2),
  amount NUMERIC(15, 2),
  broker_share NUMERIC(15, 2),
  commission_rate NUMERIC(7, 4),
  reference_number TEXT,
  document_date DATE,
  tin TEXT,
  bank_name TEXT,
  ai_summary TEXT,
  ai_extracted JSONB,
  ai_model TEXT,
  ai_error TEXT,
  analyzed_at TIMESTAMPTZ,

  -- Audit
  uploaded_by UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  uploaded_by_name TEXT,
  uploaded_by_role TEXT,
  assigned_area TEXT,
  is_deleted BOOLEAN NOT NULL DEFAULT false,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_sales_attachment_readings_created
  ON public.sales_attachment_readings (created_at DESC)
  WHERE is_deleted = false;

CREATE INDEX IF NOT EXISTS idx_sales_attachment_readings_batch
  ON public.sales_attachment_readings (batch_id);

CREATE INDEX IF NOT EXISTS idx_sales_attachment_readings_status
  ON public.sales_attachment_readings (status);

CREATE INDEX IF NOT EXISTS idx_sales_attachment_readings_document_type
  ON public.sales_attachment_readings (document_type);

-- Keep updated_at current
CREATE OR REPLACE FUNCTION public.update_sales_attachment_readings_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_sales_attachment_readings_updated_at ON public.sales_attachment_readings;
CREATE TRIGGER trg_sales_attachment_readings_updated_at
  BEFORE UPDATE ON public.sales_attachment_readings
  FOR EACH ROW
  EXECUTE FUNCTION public.update_sales_attachment_readings_updated_at();

-- Row Level Security: active super admins, admins and secretaries only
ALTER TABLE public.sales_attachment_readings ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'sales_attachment_readings'
      AND policyname = 'Staff can manage sales attachment readings'
  ) THEN
    CREATE POLICY "Staff can manage sales attachment readings"
      ON public.sales_attachment_readings
      FOR ALL
      TO authenticated
      USING (
        EXISTS (
          SELECT 1 FROM public.user_profiles p
          WHERE p.auth_user_id = auth.uid()
            AND p.role::text IN ('super_admin', 'admin', 'secretary')
            AND p.status::text = 'active'
        )
      )
      WITH CHECK (
        EXISTS (
          SELECT 1 FROM public.user_profiles p
          WHERE p.auth_user_id = auth.uid()
            AND p.role::text IN ('super_admin', 'admin', 'secretary')
            AND p.status::text = 'active'
        )
      );
  END IF;
END
$$;

-- Reload PostgREST schema cache
NOTIFY pgrst, 'reload schema';
