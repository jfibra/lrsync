-- Old Received & Old Releases (Commissions > Old Received / Old Releases)
--
-- Historical commission paperwork uploaded as images / PDFs and read by AI:
--   old_received_records : proof of commission RECEIVED by Leuterio Realty & Brokerage from developers
--                          (developer commission vouchers / statements, deposit slips, BIR 2307, ORs / ARs)
--   old_release_records  : proof of commission RELEASED by Leuterio to agents / team leaders
--                          (Leuterio commission vouchers / slips, deposit slips into the agent's account)
--
-- Each row is ONE uploaded file. The main facts are typed columns; everything the AI read is also kept in
-- ai_extracted (full JSON), key_fields (other labeled facts), line_items (table rows) and raw_text (a plain
-- transcription of the document) so the data can be searched and re-used later (reports, Claude, etc.).
-- Safe to run more than once.

-- ---------------------------------------------------------------------------
-- OLD RECEIVED
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.old_received_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID,

  -- Stored file
  file_name TEXT NOT NULL,
  source_zip_name TEXT,
  file_url TEXT NOT NULL,
  mime_type TEXT,
  file_kind TEXT NOT NULL DEFAULT 'image' CHECK (file_kind IN ('image', 'pdf')),
  original_size_bytes BIGINT,
  stored_size_bytes BIGINT,
  page_count INTEGER,

  -- AI reading status
  status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'completed', 'failed')),

  -- Document
  document_type TEXT,
  documents_found JSONB NOT NULL DEFAULT '[]'::jsonb,
  document_date DATE,
  reference_number TEXT,

  -- Sale
  developer_name TEXT,
  project_name TEXT,
  unit TEXT,
  buyer_name TEXT,
  agent_name TEXT,
  reservation_date DATE,
  tcp NUMERIC(15, 2),

  -- Commission
  commission_tranche TEXT,
  gross_commission NUMERIC(15, 2),
  vat_amount NUMERIC(15, 2),
  withholding_tax NUMERIC(15, 2),
  net_commission NUMERIC(15, 2),
  amount NUMERIC(15, 2),
  particulars TEXT,

  -- Payor / payee (BIR 2307, OR / AR)
  payor_name TEXT,
  payor_tin TEXT,
  payee_name TEXT,
  payee_tin TEXT,
  atc_code TEXT,
  income_payment NUMERIC(15, 2),
  tax_withheld NUMERIC(15, 2),
  period_from DATE,
  period_to DATE,

  -- Deposit
  bank_name TEXT,
  bank_branch TEXT,
  account_name TEXT,
  account_number TEXT,
  deposit_date DATE,
  deposit_amount NUMERIC(15, 2),
  depositor_name TEXT,
  deposit_reference TEXT,
  payment_method TEXT,
  check_number TEXT,
  check_bank TEXT,

  -- Everything else the AI read
  line_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  key_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  raw_text TEXT,
  ai_summary TEXT,
  ai_extracted JSONB,
  ai_model TEXT,
  ai_error TEXT,
  reader_version INTEGER,
  analyzed_at TIMESTAMPTZ,

  -- Audit
  uploaded_by UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  uploaded_by_name TEXT,
  uploaded_by_role TEXT,
  assigned_area TEXT,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_old_received_created_at ON public.old_received_records (created_at DESC) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_old_received_status ON public.old_received_records (status) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_old_received_document_type ON public.old_received_records (document_type) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_old_received_document_date ON public.old_received_records (document_date) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_old_received_batch ON public.old_received_records (batch_id);
CREATE INDEX IF NOT EXISTS idx_old_received_reference ON public.old_received_records (reference_number);
CREATE INDEX IF NOT EXISTS idx_old_received_buyer ON public.old_received_records (lower(buyer_name));
CREATE INDEX IF NOT EXISTS idx_old_received_developer ON public.old_received_records (lower(developer_name));

COMMENT ON TABLE public.old_received_records IS
  'Historical proof of commission RECEIVED by Leuterio Realty & Brokerage from developers: developer commission vouchers/statements, bank deposit slips, BIR Form 2307, Official/Acknowledgement Receipts. One row per uploaded file, read by AI.';
COMMENT ON COLUMN public.old_received_records.document_type IS 'Main document in the file: Developer Commission Voucher, Deposit Slip, BIR 2307, Official Receipt, Acknowledgement Receipt, Check, Statement of Account, Other';
COMMENT ON COLUMN public.old_received_records.documents_found IS 'All document types visible in the file (one file can hold e.g. a voucher and its deposit slip)';
COMMENT ON COLUMN public.old_received_records.document_date IS 'Main date printed on the document';
COMMENT ON COLUMN public.old_received_records.reference_number IS 'Main document number: developer voucher no., OR/AR no., check no., deposit transaction no.';
COMMENT ON COLUMN public.old_received_records.unit IS 'Unit / block / lot / phase of the property';
COMMENT ON COLUMN public.old_received_records.commission_tranche IS 'Commission tranche or release label as printed, e.g. RF, EQ6, DP, 1st comm, Full';
COMMENT ON COLUMN public.old_received_records.net_commission IS 'Net commission received from the developer for this sale/document';
COMMENT ON COLUMN public.old_received_records.amount IS 'The main money amount of the document (net comm, deposit amount, OR amount, or total)';
COMMENT ON COLUMN public.old_received_records.payor_name IS 'Who paid (usually the developer); for ORs the "received from" party';
COMMENT ON COLUMN public.old_received_records.payee_name IS 'Who was paid (usually Leuterio Realty & Brokerage)';
COMMENT ON COLUMN public.old_received_records.atc_code IS 'BIR 2307 ATC code, e.g. WC160';
COMMENT ON COLUMN public.old_received_records.income_payment IS 'BIR 2307 amount of income payment';
COMMENT ON COLUMN public.old_received_records.tax_withheld IS 'BIR 2307 tax withheld';
COMMENT ON COLUMN public.old_received_records.account_name IS 'Account name the money was deposited into';
COMMENT ON COLUMN public.old_received_records.deposit_reference IS 'Deposit slip transaction / sequence / validation number';
COMMENT ON COLUMN public.old_received_records.payment_method IS 'Cash, Check, Online / Fund Transfer, etc.';
COMMENT ON COLUMN public.old_received_records.line_items IS 'Table rows found on the document (project, unit, reservation_date, buyer, agent, tranche, amount, description)';
COMMENT ON COLUMN public.old_received_records.key_fields IS 'Other labeled facts the AI found, as [{label, value}]';
COMMENT ON COLUMN public.old_received_records.raw_text IS 'Plain-text transcription of everything legible on the document';
COMMENT ON COLUMN public.old_received_records.ai_extracted IS 'Full JSON returned by the AI reader';

-- ---------------------------------------------------------------------------
-- OLD RELEASES
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.old_release_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID,

  -- Stored file
  file_name TEXT NOT NULL,
  source_zip_name TEXT,
  file_url TEXT NOT NULL,
  mime_type TEXT,
  file_kind TEXT NOT NULL DEFAULT 'image' CHECK (file_kind IN ('image', 'pdf')),
  original_size_bytes BIGINT,
  stored_size_bytes BIGINT,
  page_count INTEGER,

  -- AI reading status
  status TEXT NOT NULL DEFAULT 'processing' CHECK (status IN ('processing', 'completed', 'failed')),

  -- Document
  document_type TEXT,
  documents_found JSONB NOT NULL DEFAULT '[]'::jsonb,
  document_date DATE,
  reference_number TEXT,
  voucher_number TEXT,
  slip_type TEXT,

  -- Sale
  developer_name TEXT,
  project_name TEXT,
  unit TEXT,
  buyer_name TEXT,
  agent_name TEXT,
  reservation_date DATE,
  commission_status TEXT,

  -- Commission computation (Leuterio commission slip)
  released_from_developer NUMERIC(15, 2),
  exclusive_of_vat NUMERIC(15, 2),
  rate_percent NUMERIC(7, 3),
  total_amount NUMERIC(15, 2),
  vat_amount NUMERIC(15, 2),
  withholding_tax NUMERIC(15, 2),
  net_commission NUMERIC(15, 2),
  amount NUMERIC(15, 2),

  -- Developer voucher attached on the slip
  developer_voucher_number TEXT,
  commission_tranche TEXT,

  -- Deposit (release paid to the agent)
  bank_name TEXT,
  bank_branch TEXT,
  account_name TEXT,
  account_number TEXT,
  deposit_date DATE,
  deposit_amount NUMERIC(15, 2),
  depositor_name TEXT,
  deposit_reference TEXT,
  payment_method TEXT,
  check_number TEXT,

  -- Everything else the AI read
  line_items JSONB NOT NULL DEFAULT '[]'::jsonb,
  key_fields JSONB NOT NULL DEFAULT '[]'::jsonb,
  raw_text TEXT,
  ai_summary TEXT,
  ai_extracted JSONB,
  ai_model TEXT,
  ai_error TEXT,
  reader_version INTEGER,
  analyzed_at TIMESTAMPTZ,

  -- Audit
  uploaded_by UUID REFERENCES public.user_profiles(id) ON DELETE SET NULL,
  uploaded_by_name TEXT,
  uploaded_by_role TEXT,
  assigned_area TEXT,
  is_deleted BOOLEAN NOT NULL DEFAULT FALSE,
  deleted_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_old_release_created_at ON public.old_release_records (created_at DESC) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_old_release_status ON public.old_release_records (status) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_old_release_document_type ON public.old_release_records (document_type) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_old_release_document_date ON public.old_release_records (document_date) WHERE is_deleted = FALSE;
CREATE INDEX IF NOT EXISTS idx_old_release_batch ON public.old_release_records (batch_id);
CREATE INDEX IF NOT EXISTS idx_old_release_voucher ON public.old_release_records (voucher_number);
CREATE INDEX IF NOT EXISTS idx_old_release_agent ON public.old_release_records (lower(agent_name));
CREATE INDEX IF NOT EXISTS idx_old_release_buyer ON public.old_release_records (lower(buyer_name));

COMMENT ON TABLE public.old_release_records IS
  'Historical proof of commission RELEASED by Leuterio Realty & Brokerage to agents / team leaders: Leuterio commission vouchers / commission slips and deposit slips into the agent''s account. One row per uploaded file, read by AI.';
COMMENT ON COLUMN public.old_release_records.document_type IS 'Main document in the file: Commission Voucher (Leuterio), Deposit Slip, Developer Commission Voucher, Acknowledgement Receipt, Check, Other';
COMMENT ON COLUMN public.old_release_records.documents_found IS 'All document types visible in the file';
COMMENT ON COLUMN public.old_release_records.voucher_number IS 'Leuterio commission voucher / slip number, e.g. 17812 (3)';
COMMENT ON COLUMN public.old_release_records.slip_type IS 'Slip type printed on the voucher: Non-VAT, VAT w/ Invoice, VAT w/o Invoice, VAT without Rate, W/o Invoice, Rate w/o Invoice';
COMMENT ON COLUMN public.old_release_records.agent_name IS 'Agent / team leader the commission was released to';
COMMENT ON COLUMN public.old_release_records.buyer_name IS 'Client / buyer of the sale';
COMMENT ON COLUMN public.old_release_records.commission_status IS 'Commission status / tranche on the slip, e.g. RF, 1st comm, Equity 39 of 48';
COMMENT ON COLUMN public.old_release_records.released_from_developer IS 'Amount released from the developer for this sale (slip: Released from Developer)';
COMMENT ON COLUMN public.old_release_records.rate_percent IS 'Agent commission rate in percent (slip: Rate (%))';
COMMENT ON COLUMN public.old_release_records.total_amount IS 'Slip: Total (before VAT / withholding deductions)';
COMMENT ON COLUMN public.old_release_records.net_commission IS 'Slip: Net Comm. paid to the agent';
COMMENT ON COLUMN public.old_release_records.amount IS 'The main money amount of the document (net comm or deposit amount)';
COMMENT ON COLUMN public.old_release_records.developer_voucher_number IS 'Number of the developer voucher attached on the slip, e.g. 0017812';
COMMENT ON COLUMN public.old_release_records.commission_tranche IS 'Tranche printed on the developer voucher attachment, e.g. RF, EQ6';
COMMENT ON COLUMN public.old_release_records.account_name IS 'Account name the release was deposited into (usually the agent)';
COMMENT ON COLUMN public.old_release_records.deposit_reference IS 'Deposit slip transaction / sequence / validation number';
COMMENT ON COLUMN public.old_release_records.line_items IS 'Table rows found on the document (project, unit, reservation_date, buyer, agent, tranche, amount, description)';
COMMENT ON COLUMN public.old_release_records.key_fields IS 'Other labeled facts the AI found, as [{label, value}]';
COMMENT ON COLUMN public.old_release_records.raw_text IS 'Plain-text transcription of everything legible on the document';
COMMENT ON COLUMN public.old_release_records.ai_extracted IS 'Full JSON returned by the AI reader';

-- ---------------------------------------------------------------------------
-- updated_at triggers + RLS (staff only), for both tables
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.set_old_records_updated_at()
RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = NOW();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_old_received_records_updated_at ON public.old_received_records;
CREATE TRIGGER trg_old_received_records_updated_at
  BEFORE UPDATE ON public.old_received_records
  FOR EACH ROW EXECUTE FUNCTION public.set_old_records_updated_at();

DROP TRIGGER IF EXISTS trg_old_release_records_updated_at ON public.old_release_records;
CREATE TRIGGER trg_old_release_records_updated_at
  BEFORE UPDATE ON public.old_release_records
  FOR EACH ROW EXECUTE FUNCTION public.set_old_records_updated_at();

ALTER TABLE public.old_received_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.old_release_records ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Staff can manage old received records" ON public.old_received_records;
CREATE POLICY "Staff can manage old received records"
  ON public.old_received_records
  FOR ALL
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.auth_user_id = auth.uid()
        AND up.role IN ('super_admin', 'admin', 'secretary')
        AND up.status = 'active'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.auth_user_id = auth.uid()
        AND up.role IN ('super_admin', 'admin', 'secretary')
        AND up.status = 'active'
    )
  );

DROP POLICY IF EXISTS "Staff can manage old release records" ON public.old_release_records;
CREATE POLICY "Staff can manage old release records"
  ON public.old_release_records
  FOR ALL
  TO authenticated
  USING (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.auth_user_id = auth.uid()
        AND up.role IN ('super_admin', 'admin', 'secretary')
        AND up.status = 'active'
    )
  )
  WITH CHECK (
    EXISTS (
      SELECT 1 FROM public.user_profiles up
      WHERE up.auth_user_id = auth.uid()
        AND up.role IN ('super_admin', 'admin', 'secretary')
        AND up.status = 'active'
    )
  );

NOTIFY pgrst, 'reload schema';
