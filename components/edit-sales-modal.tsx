"use client"

import type React from "react"

import { useState, useEffect } from "react"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Upload, X, AlertCircle } from "lucide-react"
import { format } from "date-fns"
import { useAuth } from "@/contexts/auth-context"
import { supabase } from "@/lib/supabase/client"
import type { Sales } from "@/types/sales"
import type { TaxpayerListing } from "@/types/taxpayer"
import { logNotification } from "@/utils/logNotification"
import { useRouter } from "next/navigation";
import { formatS3Url } from "@/utils/s3-url";
import { PHILIPPINE_BANKS } from "@/lib/philippine-banks"
import { TaxMonthPicker } from "@/components/tax-month-picker";

interface EditSalesModalProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  sale: Sales | null
  onSaleUpdated?: () => void
}

interface TaxMonthOption {
  label: string
  value: string
}

interface FileUpload {
  id: string
  name: string
  files: File[]
  required: boolean
  uploading: boolean
  uploadedUrls: string[]
  existingUrls: string[]
}

// Direct S3 Upload function via Presigned URL (bypasses server payload limits)
const uploadToS3API = async (
  file: File,
  taxMonth: string,
  tin: string,
  fileType: string,
  existingFileCount: number,
): Promise<string> => {
  try {
    // 1. Get presigned upload URL from lightweight metadata (< 1 KB)
    const presignedRes = await fetch("/api/get-s3-upload-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        fileName: file.name,
        fileType: file.type || "application/octet-stream",
        category: "sales",
        attachmentType: fileType,
        taxMonth,
        tin,
        existingCount: existingFileCount,
      }),
    })

    if (!presignedRes.ok) {
      const errText = await presignedRes.text()
      let msg = `Presigned URL generation failed: ${presignedRes.status}`
      try {
        const json = JSON.parse(errText)
        msg = json.error || msg
      } catch {}
      throw new Error(msg)
    }

    const { uploadUrl, publicUrl } = await presignedRes.json()

    // 2. Upload file directly from browser to Amazon S3
    const s3Res = await fetch(uploadUrl, {
      method: "PUT",
      headers: {
        "Content-Type": file.type || "application/octet-stream",
      },
      body: file,
    })

    if (!s3Res.ok) {
      throw new Error(`Direct S3 upload failed with status ${s3Res.status} ${s3Res.statusText}`)
    }

    return formatS3Url(publicUrl)
  } catch (error) {
    console.error("Direct S3 Upload error:", error)
    throw new Error(
      error instanceof Error ? error.message : "Failed to upload file to S3"
    )
  }
}

export function EditSalesModal({ open, onOpenChange, sale, onSaleUpdated }: EditSalesModalProps) {
  const router = useRouter();
  const { user, profile } = useAuth(); // (if not already)
  const [loading, setLoading] = useState(false)

  // Form state
  const [taxMonth, setTaxMonth] = useState("")
  const [tinSearch, setTinSearch] = useState("")
  const [selectedTin, setSelectedTin] = useState<TaxpayerListing | null>(null)
  const [name, setName] = useState("")
  const [substreetStreetBrgy, setSubstreetStreetBrgy] = useState("")
  const [districtCityZip, setDistrictCityZip] = useState("")
  const [grossTaxable, setGrossTaxable] = useState("")
  const [totalActualAmount, setTotalActualAmount] = useState("")
  const [invoiceNumber, setInvoiceNumber] = useState("")
  const [taxType, setTaxType] = useState("")
  const [saleType, setSaleType] = useState("")
  const [pickupDate, setPickupDate] = useState<Date | undefined>(new Date())
  const [bankName, setBankName] = useState("")
  const [bankAccountNo, setBankAccountNo] = useState("")
  const [dateDeposited, setDateDeposited] = useState("")

  // TIN search results
  const [tinResults, setTinResults] = useState<TaxpayerListing[]>([])
  const [searchingTin, setSearchingTin] = useState(false)
  const [showTinDropdown, setShowTinDropdown] = useState(false)

  // File uploads
  const [fileUploads, setFileUploads] = useState<FileUpload[]>([
    {
      id: "voucher",
      name: "Voucher",
      files: [],
      required: true,
      uploading: false,
      uploadedUrls: [],
      existingUrls: [],
    },
    { id: "cheque", name: "Cheque", files: [], required: false, uploading: false, uploadedUrls: [], existingUrls: [] },
    {
      id: "invoice",
      name: "Invoice",
      files: [],
      required: false,
      uploading: false,
      uploadedUrls: [],
      existingUrls: [],
    },
    {
      id: "deposit_slip",
      name: "Deposit Slip",
      files: [],
      required: true,
      uploading: false,
      uploadedUrls: [],
      existingUrls: [],
    },
    {
      id: "doc_2307",
      name: "Doc 2307",
      files: [],
      required: false,
      uploading: false,
      uploadedUrls: [],
      existingUrls: [],
    },
  ])

  // Initialize form with sale data
  useEffect(() => {
    if (sale && open) {
      setTaxMonth(sale.tax_month)
      setTinSearch(formatTinInput(sale.tin))
      setName(sale.name)
      setSubstreetStreetBrgy(sale.substreet_street_brgy || "")
      setDistrictCityZip(sale.district_city_zip || "")
      setGrossTaxable(sale.gross_taxable ? sale.gross_taxable.toLocaleString() : "")
      setTotalActualAmount(sale.total_actual_amount ? sale.total_actual_amount.toLocaleString() : "")
      setInvoiceNumber(sale.invoice_number || "")
      setTaxType(sale.tax_type)
      setSaleType(sale.sale_type || "invoice")
      setPickupDate(sale.pickup_date ? new Date(sale.pickup_date) : new Date())
      setBankName(sale.bank_name || "")
      setBankAccountNo(sale.bank_account_no || "")
      setDateDeposited(sale.date_deposited || "")

      // Initialize file uploads with existing files
      setFileUploads((prev) =>
        prev.map((upload) => ({
          ...upload,
          existingUrls: (sale[upload.id as keyof Sales] as string[]) || [],
          files: [],
          uploadedUrls: [],
        })),
      )
    }
  }, [sale, open])

  // Generate tax month options
  const generateTaxMonthOptions = (): TaxMonthOption[] => {
    const options: TaxMonthOption[] = []
    const currentDate = new Date()

    for (let i = 0; i < 36; i++) {
      const date = new Date(currentDate.getFullYear(), currentDate.getMonth() - i, 1)
      const year = date.getFullYear()
      const month = date.getMonth()
      const lastDay = new Date(year, month + 1, 0).getDate()
      const monthName = date.toLocaleDateString("en-US", { month: "long", year: "numeric" })
      const value = `${year}-${String(month + 1).padStart(2, "0")}-${String(lastDay).padStart(2, "0")}`

      options.push({
        label: monthName,
        value: value,
      })
    }

    return options
  }

  const taxMonthOptions = generateTaxMonthOptions()

  // Format TIN input - add dash after every 3 digits
  const formatTinInput = (value: string) => {
    const digits = value.replace(/\D/g, "")
    return digits.replace(/(\d{3})(?=\d)/g, "$1-")
  }

  // Format number with commas and preserve decimals
  const formatNumberWithCommas = (value: string): string => {
    if (!value) return ""

    // Remove existing commas
    const numericValue = value.replace(/,/g, "")

    // Check if it's a valid number (including decimals)
    if (isNaN(Number(numericValue))) return value

    // Split into integer and decimal parts
    const parts = numericValue.split(".")
    const integerPart = parts[0]
    const decimalPart = parts[1]

    // Format integer part with commas
    const formattedInteger = Number(integerPart).toLocaleString()

    // Combine with decimal part if it exists
    return decimalPart !== undefined ? `${formattedInteger}.${decimalPart}` : formattedInteger
  }

  const handleGrossTaxableChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawValue = e.target.value.replace(/,/g, "")
    // Allow empty string, integers, and decimals (including trailing decimal point)
    if (rawValue === "" || /^\d*\.?\d*$/.test(rawValue)) {
      const formatted = formatNumberWithCommas(rawValue)
      setGrossTaxable(formatted)
    }
  }

  const handleTotalActualAmountChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const rawValue = e.target.value.replace(/,/g, "")
    // Allow empty string, integers, and decimals (including trailing decimal point)
    if (rawValue === "" || /^\d*\.?\d*$/.test(rawValue)) {
      const formatted = formatNumberWithCommas(rawValue)
      setTotalActualAmount(formatted)
    }
  }

  // Validate file type
  const isValidFile = (file: File): boolean => {
    const validTypes = [
      "image/jpeg",
      "image/jpg",
      "image/png",
      "image/gif",
      "image/webp",
      "application/pdf",
      "text/csv",
      "application/csv",
      "application/vnd.ms-excel",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ]
    return validTypes.includes(file.type) || /\.(xlsx|xls|csv)$/i.test(file.name)
  }

  // Handle file uploads to S3
  const handleFileChange = async (uploadId: string, files: FileList | null) => {
    if (!files || !taxMonth || !tinSearch) return

    const validFiles = Array.from(files).filter((file) => {
      if (!isValidFile(file)) {
        alert(`${file.name} is not a valid file type. Only JPEG, PNG, GIF, WebP, PDF, Excel (.xlsx/.xls), and CSV files are allowed.`)
        return false
      }
      return true
    })

    if (validFiles.length === 0) return

    setFileUploads((prev) => prev.map((upload) => (upload.id === uploadId ? { ...upload, uploading: true } : upload)))

    try {
      const currentUpload = fileUploads.find((u) => u.id === uploadId)
      const existingFileCount = (currentUpload?.existingUrls.length || 0) + (currentUpload?.uploadedUrls.length || 0)

      const uploadPromises = validFiles.map(async (file, index) => {
        if (index > 0) {
          await new Promise((res) => setTimeout(res, 1000)) // 1 second delay for uniqueness
        }
        return await uploadToS3API(file, taxMonth, tinSearch, uploadId, existingFileCount + index)
      })

      const uploadedUrls = await Promise.all(uploadPromises)

      setFileUploads((prev) =>
        prev.map((upload) =>
          upload.id === uploadId
            ? {
              ...upload,
              files: [...upload.files, ...validFiles],
              uploadedUrls: [...upload.uploadedUrls, ...uploadedUrls],
              uploading: false,
            }
            : upload,
        ),
      )
    } catch (error) {
      console.error("Error uploading files:", error)
      alert(`Error uploading files: ${error instanceof Error ? error.message : "Unknown error"}. Please try again.`)

      setFileUploads((prev) =>
        prev.map((upload) => (upload.id === uploadId ? { ...upload, uploading: false } : upload)),
      )
    }
  }

  // Remove existing file
  const removeExistingFile = (uploadId: string, fileIndex: number) => {
    setFileUploads((prev) =>
      prev.map((upload) =>
        upload.id === uploadId
          ? {
            ...upload,
            existingUrls: upload.existingUrls.filter((_, index) => index !== fileIndex),
          }
          : upload,
      ),
    )
  }

  // Remove new file
  const removeNewFile = (uploadId: string, fileIndex: number) => {
    setFileUploads((prev) =>
      prev.map((upload) =>
        upload.id === uploadId
          ? {
            ...upload,
            files: upload.files.filter((_, index) => index !== fileIndex),
            uploadedUrls: upload.uploadedUrls.filter((_, index) => index !== fileIndex),
          }
          : upload,
      ),
    )
  }

  // Check if required files are available (currently none are required)
  const areRequiredFilesAvailable = (): boolean => {
    return true
  }

  // Handle form submission
  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault()
    if (!sale) return

    if (!bankName) {
      alert("Please select a Bank.")
      return
    }
    if (!bankAccountNo.trim()) {
      alert("Please enter the Bank Account No.")
      return
    }

    setLoading(true)
    try {
      const tinId = sale.tin_id
      const cleanTin = tinSearch.replace(/-/g, "")

      // Prepare file URLs (combine existing and new uploads)
      const fileArrays = {
        cheque: [
          ...(fileUploads.find((f) => f.id === "cheque")?.existingUrls || []),
          ...(fileUploads.find((f) => f.id === "cheque")?.uploadedUrls || []),
        ],
        voucher: [
          ...(fileUploads.find((f) => f.id === "voucher")?.existingUrls || []),
          ...(fileUploads.find((f) => f.id === "voucher")?.uploadedUrls || []),
        ],
        doc_2307: [
          ...(fileUploads.find((f) => f.id === "doc_2307")?.existingUrls || []),
          ...(fileUploads.find((f) => f.id === "doc_2307")?.uploadedUrls || []),
        ],
        invoice: [
          ...(fileUploads.find((f) => f.id === "invoice")?.existingUrls || []),
          ...(fileUploads.find((f) => f.id === "invoice")?.uploadedUrls || []),
        ],
        deposit_slip: [
          ...(fileUploads.find((f) => f.id === "deposit_slip")?.existingUrls || []),
          ...(fileUploads.find((f) => f.id === "deposit_slip")?.uploadedUrls || []),
        ],
      }

      const formattedPickupDate = pickupDate ? format(pickupDate, "yyyy-MM-dd") : null

      // Update sales record
      const salesData = {
        tax_month: taxMonth,
        tin_id: tinId,
        tin: cleanTin,
        name: name,
        substreet_street_brgy: substreetStreetBrgy || null,
        district_city_zip: districtCityZip || null,
        gross_taxable: Number.parseFloat(grossTaxable.replace(/,/g, "")) || 0,
        total_actual_amount: Number.parseFloat(totalActualAmount.replace(/,/g, "")) || 0,
        invoice_number: invoiceNumber || null,
        tax_type: taxType,
        sale_type: saleType,
        pickup_date: formattedPickupDate,
        bank_name: bankName || null,
        bank_account_no: bankAccountNo.trim() || null,
        date_deposited: dateDeposited || null,
        cheque: fileArrays.cheque,
        voucher: fileArrays.voucher,
        doc_2307: fileArrays.doc_2307,
        invoice: fileArrays.invoice,
        deposit_slip: fileArrays.deposit_slip,
        updated_at: new Date().toISOString(),
      }

      const { error: salesError } = await supabase.from("sales").update(salesData).eq("id", sale.id)

      if (salesError) {
        console.error("Sales update error:", salesError)
        throw salesError
      }

      // Gather all file attachment URLs for meta
      const fileMeta: Record<string, string[]> = {}
      fileUploads.forEach((upload) => {
        const allUrls = [...(upload.existingUrls || []), ...(upload.uploadedUrls || [])]
        if (allUrls.length > 0) {
          fileMeta[upload.id] = allUrls
        }
      })
      // Log notification for all roles
      await logNotification(supabase, {
        action: "sales_updated",
        user_uuid: profile?.id || "",
        user_name: profile?.full_name || profile?.first_name || profile?.id || "Unknown",
        user_email: profile?.email || "",
        description: `Sales record updated for ${name} (TIN: ${tinSearch})`,
        ip_address: "", // Optionally get from request headers
        location: null, // Optionally provide location info
        user_agent: typeof window !== "undefined" ? window.navigator.userAgent : "",
        meta: JSON.stringify({
          saleId: sale.id,
          updatedBy: profile?.full_name || "",
          role: profile?.role || "",
          file_attachments: fileMeta,
        }),
      })

      // Success
      onOpenChange(false)
      onSaleUpdated?.()
      router.replace(`/dashboard/${profile?.role === "super_admin" ? "super-admin" : profile?.role}/sales`)
    } catch (error) {
      console.error("Error updating sales record:", error)
      alert("Error updating sales record. Please try again.")
    } finally {
      setLoading(false)
    }
  }

  if (!sale) return null

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl max-h-[90vh] overflow-y-auto bg-white text-[#001f3f]">
        <DialogHeader>
          <DialogTitle className="text-2xl font-bold text-[#001f3f]">Edit Sales Record</DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="space-y-6">
          {/* First Row */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            {/* Tax Month (Supports Past & Future Dates) */}
            <div className="space-y-2">
              <Label htmlFor="tax-month" className="text-sm font-medium text-[#001f3f]">
                Tax Month *
              </Label>
              <TaxMonthPicker
                id="tax-month"
                value={taxMonth}
                onValueChange={setTaxMonth}
                triggerClassName="border-[#001f3f] focus:border-blue-500 focus:ring-blue-500 text-[#001f3f] bg-white"
              />
            </div>

            {/* Tax Type */}
            <div className="space-y-2">
              <Label htmlFor="tax-type" className="text-sm font-medium text-[#001f3f]">
                Tax Type *
              </Label>
              <Select value={taxType} onValueChange={setTaxType} required>
                <SelectTrigger className="border-[#001f3f] focus:border-blue-500 focus:ring-blue-500 text-[#001f3f] bg-white">
                  <SelectValue placeholder="Select tax type..." />
                </SelectTrigger>
                <SelectContent className="bg-white">
                  <SelectItem value="vat" className="text-[#001f3f] hover:bg-gray-100">
                    VAT
                  </SelectItem>
                  <SelectItem value="non-vat" className="text-[#001f3f] hover:bg-gray-100">
                    Non-VAT
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Sale Type */}
            <div className="space-y-2">
              <Label htmlFor="sale-type" className="text-sm font-medium text-[#001f3f]">
                Sale Type *
              </Label>
              <Select value={saleType} onValueChange={setSaleType} required>
                <SelectTrigger className="border-[#001f3f] focus:border-blue-500 focus:ring-blue-500 text-[#001f3f] bg-white">
                  <SelectValue placeholder="Select sale type..." />
                </SelectTrigger>
                <SelectContent className="bg-white">
                  <SelectItem value="invoice" className="text-[#001f3f] hover:bg-gray-100">
                    Invoice
                  </SelectItem>
                  <SelectItem value="non-invoice" className="text-[#001f3f] hover:bg-gray-100">
                    No Invoice
                  </SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
          <hr />
          {/* Second Row */}
          <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
            {/* TIN Search - Read Only */}
            <div className="space-y-2 relative">
              <Label htmlFor="tin" className="text-sm font-medium text-[#001f3f]">
                TIN # (Read Only)
              </Label>
              <Input
                id="tin"
                value={tinSearch}
                readOnly
                className="border-[#001f3f] bg-gray-200 text-[#001f3f] cursor-not-allowed"
              />
            </div>

            {/* Name - Read Only */}
            <div className="space-y-2">
              <Label htmlFor="name" className="text-sm font-medium text-[#001f3f]">
                Name (Read Only)
              </Label>
              <Input
                id="name"
                value={name}
                readOnly
                className="border-[#001f3f] bg-gray-200 text-[#001f3f] cursor-not-allowed"
              />
            </div>

            {/* Address Fields - Read Only */}
            <div className="space-y-2">
              <Label htmlFor="substreet" className="text-sm font-medium text-[#001f3f]">
                Substreet/Street/Barangay (Read Only)
              </Label>
              <Input
                id="substreet"
                value={substreetStreetBrgy}
                readOnly
                className="border-[#001f3f] bg-gray-200 text-[#001f3f] cursor-not-allowed"
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="district" className="text-sm font-medium text-[#001f3f]">
                District/City/ZIP (Read Only)
              </Label>
              <Input
                id="district"
                value={districtCityZip}
                readOnly
                className="border-[#001f3f] bg-gray-200 text-[#001f3f] cursor-not-allowed"
              />
            </div>
          </div>
          <hr />
          {/* Third Row */}
          <div className="grid grid-cols-1 md:grid-cols-4 gap-4">
            {/* Gross Taxable */}
            <div className="space-y-2">
              <Label htmlFor="gross-taxable" className="text-sm font-medium text-[#001f3f]">
                Gross Taxable *
              </Label>
              <Input
                id="gross-taxable"
                value={grossTaxable}
                onChange={handleGrossTaxableChange}
                placeholder="0"
                className="border-[#001f3f] focus:border-blue-500 focus:ring-blue-500 text-[#001f3f] bg-white"
                required
              />
            </div>

            {/* Total Actual Amount */}
            <div className="space-y-2">
              <Label htmlFor="total-actual-amount" className="text-sm font-medium text-[#001f3f]">
                Total Actual Amount *
              </Label>
              <Input
                id="total-actual-amount"
                value={totalActualAmount}
                onChange={handleTotalActualAmountChange}
                placeholder="0"
                className="border-[#001f3f] focus:border-blue-500 focus:ring-blue-500 text-[#001f3f] bg-white"
                required
              />
            </div>

            {/* Invoice Number */}
            <div className="space-y-2">
              <Label htmlFor="invoice-number" className="text-sm font-medium text-[#001f3f]">
                Invoice Number
              </Label>
              <Input
                id="invoice-number"
                value={invoiceNumber}
                onChange={(e) => setInvoiceNumber(e.target.value)}
                placeholder="Invoice number"
                className="border-[#001f3f] focus:border-blue-500 focus:ring-blue-500 text-[#001f3f] bg-white"
              />
            </div>

            {/* Pickup Date */}
            <div className="space-y-2">
              <Label htmlFor="pickup-date" className="text-sm font-medium text-[#001f3f]">
                Pickup Date
              </Label>
              <Input
                type="date"
                id="pickup-date"
                value={pickupDate ? format(pickupDate, "yyyy-MM-dd") : ""}
                onChange={e => {
                  setPickupDate(e.target.value ? new Date(e.target.value) : undefined)
                }}
                className="border-[#001f3f] focus:border-blue-500 focus:ring-blue-500 text-[#001f3f] bg-[#e5e7eb]"
                min="1900-01-01"
                max={format(new Date(), "yyyy-MM-dd")}
              />
            </div>
          </div>

          {/* Bank & Deposit Information (bank + account required) */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4 border-t pt-4">
            <div className="space-y-2">
              <Label htmlFor="edit_bank_name" className="text-sm font-medium text-[#001f3f]">
                Bank *
              </Label>
              <Select value={bankName || ""} onValueChange={setBankName}>
                <SelectTrigger id="edit_bank_name" className="bg-white text-[#001f3f] border-[#001f3f]">
                  <SelectValue placeholder="Select Philippine bank" />
                </SelectTrigger>
                <SelectContent className="bg-white max-h-64">
                  {PHILIPPINE_BANKS.map((bank) => (
                    <SelectItem key={bank} value={bank}>
                      {bank}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>

            <div className="space-y-2">
              <Label htmlFor="edit_bank_account_no" className="text-sm font-medium text-[#001f3f]">
                Bank Account No. *
              </Label>
              <Input
                id="edit_bank_account_no"
                value={bankAccountNo}
                onChange={(e) => setBankAccountNo(e.target.value)}
                placeholder="Account number"
                required
                className="bg-white text-[#001f3f] border-[#001f3f]"
              />
            </div>

            <div className="space-y-2">
              <Label htmlFor="edit_date_deposited" className="text-sm font-medium text-[#001f3f]">
                Date Deposited (Optional)
              </Label>
              <Input
                type="date"
                id="edit_date_deposited"
                value={dateDeposited}
                onChange={(e) => setDateDeposited(e.target.value)}
                className="bg-white text-[#001f3f] border-[#001f3f]"
              />
            </div>
          </div>

          {/* File Upload Section */}
          <div className="space-y-4">
            <Label className="text-lg font-semibold text-[#001f3f]">File Attachments</Label>
            <div className="text-sm text-[#001f3f]/80 mb-4">
              <AlertCircle className="inline h-4 w-4 mr-1" />
              Required: None | Optional: Voucher, Deposit Slip, Cheque, Invoice, Doc 2307
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
              {fileUploads.map((upload) => (
                <div key={upload.id} className="space-y-2">
                  <Label className="text-sm font-medium text-[#001f3f] flex items-center">
                    {upload.name}
                    {upload.required && <span className="text-red-500 ml-1">*</span>}
                  </Label>

                  {/* Existing Files */}
                  {upload.existingUrls.length > 0 && (
                    <div className="space-y-2">
                      <div className="text-xs text-[#001f3f]/60">Existing Files:</div>
                      {upload.existingUrls.map((url, index) => (
                        <div key={index} className="flex items-center justify-between bg-blue-50 p-2 rounded text-xs">
                          <span className="truncate flex-1 text-[#001f3f]">
                            Existing {upload.name} {index + 1}
                          </span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => removeExistingFile(upload.id, index)}
                            className="h-6 w-6 p-0 hover:bg-red-100"
                          >
                            <X className="h-3 w-3 text-red-500" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* New Files */}
                  {upload.files.length > 0 && (
                    <div className="space-y-2">
                      <div className="text-xs text-[#001f3f]/60">New Files:</div>
                      {upload.files.map((file, index) => (
                        <div key={index} className="flex items-center justify-between bg-green-50 p-2 rounded text-xs">
                          <span className="truncate flex-1 text-[#001f3f]">{file.name}</span>
                          <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            onClick={() => removeNewFile(upload.id, index)}
                            className="h-6 w-6 p-0 hover:bg-red-100"
                            disabled={upload.uploading}
                          >
                            <X className="h-3 w-3 text-red-500" />
                          </Button>
                        </div>
                      ))}
                    </div>
                  )}

                  {/* Upload Area */}
                  <div className="border-2 border-dashed rounded-lg p-4 transition-colors border-[#001f3f] hover:border-blue-400">
                    <input
                      id={upload.id}
                      type="file"
                      multiple
                      accept="image/*,application/pdf,.xls,.xlsx,.csv,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv"
                      className="hidden"
                      onChange={(e) => handleFileChange(upload.id, e.target.files)}
                      disabled={upload.uploading || !taxMonth || !tinSearch}
                    />
                    <label
                      htmlFor={upload.id}
                      className={`flex flex-col items-center justify-center cursor-pointer ${upload.uploading || !taxMonth || !tinSearch ? "opacity-50 cursor-not-allowed" : ""
                        }`}
                    >
                      {upload.uploading ? (
                        <>
                          <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-blue-500 mb-2"></div>
                          <span className="text-xs text-[#001f3f]/60">Uploading...</span>
                        </>
                      ) : (
                        <>
                          <Upload className="h-6 w-6 text-[#001f3f] mb-2" />
                          <span className="text-xs text-[#001f3f]/60">
                            {!taxMonth || !tinSearch ? "Select tax month & TIN first" : "Add more files"}
                          </span>
                        </>
                      )}
                    </label>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Form Actions */}
          <div className="flex justify-end space-x-4 pt-6 border-t">
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
              disabled={loading}
              className="border-[#001f3f] bg-white hover:bg-[#001f3f]/10 text-[#001f3f]"
            >
              Cancel
            </Button>
            <Button
              type="submit"
              disabled={loading || !areRequiredFilesAvailable() || fileUploads.some((f) => f.uploading)}
              className="bg-gradient-to-r from-blue-600 to-purple-600 hover:from-blue-700 hover:to-purple-700 text-white"
            >
              {loading ? (
                <>
                  <div className="animate-spin rounded-full h-4 w-4 border-b-2 border-white mr-2"></div>
                  Updating...
                </>
              ) : (
                "Update Sales Record"
              )}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  )
}
