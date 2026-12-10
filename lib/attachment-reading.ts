// Shared (server + browser) types and DB column mapping for the Attachments Reader.

export const ATTACHMENT_READINGS_TABLE = "sales_attachment_readings"

export interface AttachmentKeyField {
  label: string
  value: string
}

export interface AttachmentReading {
  document_type: string | null
  buyer_name: string | null
  developer_name: string | null
  project_name: string | null
  property_details: string | null
  agent_name: string | null
  tcp: number | null
  amount: number | null
  broker_share: number | null
  broker_share_label: string | null
  commission_rate: number | null
  reference_number: string | null
  document_date: string | null
  tin: string | null
  bank_name: string | null
  summary: string | null
  key_fields: AttachmentKeyField[]
  /** Set when the AI could not read the file (status "unreadable"); null when it was read. */
  unreadable_reason: string | null
  reader_version: number
}

export interface AnalyzeAttachmentResponse {
  ok: boolean
  reading?: AttachmentReading
  model?: string
  error?: string
  /** true when the server already wrote this result to sales_attachment_readings */
  saved?: boolean
  /** true when the failure is about the file (timeout / unusable answer), not the AI service */
  fileProblem?: boolean
}

/** Maps an AI reading onto the sales_attachment_readings columns ("unreadable" when it could not be read). */
export function readingToColumns(reading: AttachmentReading, model: string | null): Record<string, unknown> {
  return {
    status: reading.unreadable_reason ? "unreadable" : "completed",
    unreadable_reason: reading.unreadable_reason ?? null,
    document_type: reading.document_type,
    buyer_name: reading.buyer_name,
    developer_name: reading.developer_name,
    project_name: reading.project_name,
    property_details: reading.property_details,
    agent_name: reading.agent_name,
    tcp: reading.tcp,
    amount: reading.amount,
    broker_share: reading.broker_share,
    commission_rate: reading.commission_rate,
    reference_number: reading.reference_number,
    document_date: reading.document_date,
    tin: reading.tin,
    bank_name: reading.bank_name,
    ai_summary: reading.summary,
    ai_extracted: reading,
    ai_model: model,
    ai_error: null,
    analyzed_at: new Date().toISOString(),
  }
}

