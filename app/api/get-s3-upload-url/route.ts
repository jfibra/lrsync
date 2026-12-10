import { NextRequest, NextResponse } from "next/server";
import { S3Client, PutObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { v4 as uuidv4 } from "uuid";
import { format } from "date-fns";

const s3 = new S3Client({
  region: process.env.S3_REGION,
  credentials: {
    accessKeyId: process.env.S3_ACCESS_KEY_ID!,
    secretAccessKey: process.env.S3_SECRET_ACCESS_KEY!,
  },
});

const BUCKET = process.env.S3_BUCKET_NAME!;
const PUBLIC_URL = process.env.S3_PUBLIC_URL!;

function generate8DigitNumber() {
  return Math.floor(10000000 + Math.random() * 90000000).toString();
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json();
    const {
      fileName: rawFileName,
      fileType, // e.g. "application/pdf" or "image/jpeg"
      category = "sales", // "sales" | "purchases"
      // Sales metadata
      taxMonth,
      tin,
      attachmentType = "attachment",
      existingCount = 0,
      // Purchases metadata
      tinName = "Unknown",
      tinNumber = "Unknown",
      assignedArea = "Unknown",
      userFullName = "Unknown",
      // Commission report metadata
      reportNumber = "Unknown",
      agentName = "",
      isSecretary = false,
      fileIndex = 0,
    } = body;

    const ext = rawFileName ? rawFileName.split(".").pop() || "dat" : "dat";
    const contentType = fileType || "application/octet-stream";

    let s3Key = "";
    let finalFileName = "";

    if (
      category === "commission-report" ||
      category === "commission-report-secretary" ||
      category === "commission-agent-breakdown"
    ) {
      const safeReport = (reportNumber || "Unknown").replace(/[^\w\-]+/g, "_");
      const safeArea = (assignedArea || "Unknown").replace(/[^\w\- ]+/g, "_");
      const isAgentBreakdown = category === "commission-agent-breakdown";
      const secretaryMode = category === "commission-report-secretary" || Boolean(isSecretary);

      let typeLabel = "Attachment";
      if (contentType === "application/pdf") {
        typeLabel = isAgentBreakdown
          ? "Agent_PDF_Attachment"
          : secretaryMode
            ? "Secreatary_PDF_Attachment"
            : "Accounting_PDF_Attachment";
      } else if (contentType.startsWith("image/")) {
        typeLabel = isAgentBreakdown
          ? "Agent_Image_Attachment"
          : secretaryMode
            ? "Secreatary_Image_Attachment"
            : "Accounting_Image_Attachment";
      } else if (
        contentType.includes("spreadsheet") ||
        contentType.includes("excel") ||
        /^(xlsx|xls)$/i.test(ext)
      ) {
        typeLabel = isAgentBreakdown
          ? "Agent_Excel_Attachment"
          : secretaryMode
            ? "Secreatary_Excel_Attachment"
            : "Accounting_Excel_Attachment";
      } else if (contentType.includes("csv") || /^csv$/i.test(ext)) {
        typeLabel = isAgentBreakdown
          ? "Agent_CSV_Attachment"
          : secretaryMode
            ? "Secreatary_CSV_Attachment"
            : "Accounting_CSV_Attachment";
      }

      const now = new Date();
      const fileDate = new Date(now.getTime() + (Number(fileIndex) || 0) * 1000);
      const yyyy = fileDate.getFullYear();
      const MM = String(fileDate.getMonth() + 1).padStart(2, "0");
      const dd = String(fileDate.getDate()).padStart(2, "0");
      const HH = String(fileDate.getHours()).padStart(2, "0");
      const mm = String(fileDate.getMinutes()).padStart(2, "0");
      const ss = String(fileDate.getSeconds()).padStart(2, "0");
      const datetime = `${yyyy}${MM}${dd}-${HH}${mm}${ss}`;

      const categorySlug =
        attachmentType && attachmentType !== "attachment"
          ? `${String(attachmentType).replace(/[^\w\-]+/g, "_")}_`
          : "";
      const seq = (Number(existingCount) || 0) + (Number(fileIndex) || 0) + 1;
      if (isAgentBreakdown) {
        const safeAgent = (agentName || "Agent")
          .replace(/[^\w\s\-]+/g, "")
          .trim()
          .replace(/\s+/g, "_")
          .slice(0, 40) || "Agent";
        finalFileName = `CR_${safeReport}-${safeAgent}-${categorySlug}${typeLabel}_${seq}-${datetime}.${ext}`;
        s3Key = `lrsync/commission_report_attachments/${safeArea}/CR_${safeReport}/agents/${finalFileName}`;
      } else {
        finalFileName = `CR_${safeReport}-${categorySlug}${typeLabel}_${seq}-${datetime}.${ext}`;
        s3Key = `lrsync/commission_report_attachments/${safeArea}/CR_${safeReport}/${finalFileName}`;
      }
    } else if (category === "purchases" || category === "expense-request") {
      const now = new Date();
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, "0");
      const date = String(now.getDate()).padStart(2, "0");

      const orNumber = generate8DigitNumber();
      const safeTinName = tinName.replace(/[^\w\s\-]/g, "").replace(/\s+/g, " ").trim();
      const safeTinNumber = tinNumber.replace(/[^\w\-]/g, "");
      const safeAssignedArea = assignedArea.replace(/[^\w\s\-]/g, "").replace(/\s+/g, " ").trim();
      const safeUserFullName = userFullName.replace(/[^\w\s\-]/g, "").replace(/\s+/g, " ").trim();

      const folder = category === "expense-request" ? "expense_requests" : "purchases";
      finalFileName = `OR ${orNumber} - ${safeTinName} - ${safeTinNumber} (${safeAssignedArea} - ${safeUserFullName}).${ext}`;
      s3Key = `lrsync/${folder}/${year}/${month}/${date}/${finalFileName}`;
    } else if (category === "expense-invoice") {
      const now = new Date();
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, "0");
      const date = String(now.getDate()).padStart(2, "0");
      const safeInvoiceNo = (reportNumber || tinNumber || generate8DigitNumber()).replace(/[^\w\-]/g, "_");
      finalFileName = `Expense_Invoice_${safeInvoiceNo}_${Date.now()}.${ext}`;
      s3Key = `lrsync/expense_invoices/${year}/${month}/${date}/${finalFileName}`;
    } else if (category === "voucher") {
      const now = new Date();
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, "0");
      const date = String(now.getDate()).padStart(2, "0");
      const safeVoucherNo = (reportNumber || tinNumber || generate8DigitNumber()).replace(/[^\w\-]/g, "_");
      const safeAgent = (tinName || "Agent").replace(/[^\w\s\-]/g, "").replace(/\s+/g, "_").trim();
      finalFileName = `Voucher_${safeVoucherNo}_${safeAgent}_${Date.now()}.${ext}`;
      s3Key = `lrsync/vouchers/${year}/${month}/${date}/${finalFileName}`;
    } else if (category === "collector") {
      const now = new Date();
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, "0");
      const safeDocType = (attachmentType || "attachment").replace(/[^\w\-]+/g, "_");
      const uniqueId = uuidv4();
      finalFileName = `${safeDocType}_${Date.now()}_${uniqueId.slice(0, 8)}.${ext}`;
      s3Key = `collector/${safeDocType}/${year}/${month}/${finalFileName}`;
    } else if (category === "attachment-reader" || category === "old-received" || category === "old-release") {
      const now = new Date();
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, "0");
      const date = String(now.getDate()).padStart(2, "0");
      const folder =
        category === "old-received" ? "old_received" : category === "old-release" ? "old_releases" : "attachment_reader";
      const safeBase = (rawFileName || "file").replace(/\.[^/.]+$/, "").replace(/[^\w\-]/g, "_").slice(0, 60);
      finalFileName = `${safeBase}_${uuidv4().slice(0, 8)}_${Date.now()}.${ext}`;
      s3Key = `lrsync/${folder}/${year}/${month}/${date}/${finalFileName}`;
    } else if (category === "release") {
      const now = new Date();
      const year = now.getFullYear();
      const month = String(now.getMonth() + 1).padStart(2, "0");
      const date = String(now.getDate()).padStart(2, "0");
      const safeRelease = (reportNumber || tinNumber || generate8DigitNumber()).replace(/[^\w\-]/g, "_");
      const safeBase = (rawFileName || "file").replace(/\.[^/.]+$/, "").replace(/[^\w\-]/g, "_").slice(0, 60);
      finalFileName = `Release_${safeRelease}_${safeBase}_${Date.now()}.${ext}`;
      s3Key = `lrsync/releases/${year}/${month}/${date}/${finalFileName}`;
    } else {
      // Sales category
      let year = "";
      let month = "";
      let date = "";

      if (taxMonth && taxMonth.includes("-")) {
        const d = new Date(taxMonth);
        if (!isNaN(d.getTime())) {
          year = d.getFullYear().toString();
          month = String(d.getMonth() + 1).padStart(2, "0");
          date = String(d.getDate()).padStart(2, "0");
        }
      }

      if (!year || !month || !date) {
        const now = new Date();
        year = now.getFullYear().toString();
        month = String(now.getMonth() + 1).padStart(2, "0");
        date = String(now.getDate()).padStart(2, "0");
      }

      const cleanTin = (tin || "000000000").replace(/[^0-9]/g, "") || "000000000";
      const uniqueId = uuidv4();
      const now = new Date();
      const dateStr = format(now, "MMddyyyy-HHmmss");
      const seq = Number(existingCount) || 0;

      finalFileName =
        seq > 0
          ? `${cleanTin}-${attachmentType}-${dateStr}-${uniqueId}-${seq + 1}.${ext}`
          : `${cleanTin}-${attachmentType}-${dateStr}-${uniqueId}.${ext}`;

      s3Key = `lrsync/${year}/${month}/${date}/${finalFileName}`;
    }

    // Generate presigned PUT URL
    const command = new PutObjectCommand({
      Bucket: BUCKET,
      Key: s3Key,
      ContentType: contentType,
      ACL: "public-read",
    });

    const uploadUrl = await getSignedUrl(s3, command, { expiresIn: 3600 });
    const publicUrl = `${PUBLIC_URL.replace(/\/$/, "")}/${s3Key
      .split("/")
      .map((seg) => encodeURIComponent(seg))
      .join("/")}`;

    return NextResponse.json({
      uploadUrl,
      publicUrl,
      fileName: finalFileName,
      s3Key,
    });
  } catch (error: any) {
    console.error("Error generating S3 presigned URL:", error);
    return NextResponse.json(
      { error: error.message || "Failed to generate S3 upload URL" },
      { status: 500 }
    );
  }
}
