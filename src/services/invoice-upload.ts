import { extractText } from "unpdf";

export const MAX_INVOICE_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_INVOICE_TEXT_LENGTH = 200_000;

export interface InvoiceUploadFile {
  name: string;
  type: string;
  size: number;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}

export class InvoiceUploadError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(message: string, status: number, code: string) {
    super(message);
    this.name = "InvoiceUploadError";
    this.status = status;
    this.code = code;
  }
}

export async function extractInvoiceText(file: InvoiceUploadFile): Promise<string> {
  if (!file || typeof file.name !== "string" || typeof file.type !== "string") {
    throw new InvoiceUploadError("Choose an invoice file to upload.", 400, "FILE_REQUIRED");
  }
  if (file.size <= 0) {
    throw new InvoiceUploadError("The selected file is empty.", 400, "EMPTY_FILE");
  }
  if (file.size > MAX_INVOICE_FILE_BYTES) {
    throw new InvoiceUploadError("Invoice files must be 10 MB or smaller.", 413, "FILE_TOO_LARGE");
  }

  const extension = file.name.toLowerCase().slice(file.name.lastIndexOf("."));
  const mime = file.type.toLowerCase().split(";")[0]?.trim() ?? "";
  let text: string;

  if (extension === ".pdf" && mime === "application/pdf") {
    try {
      const extracted = await extractText(new Uint8Array(await file.arrayBuffer()), { mergePages: true });
      text = extracted.text;
    } catch {
      throw new InvoiceUploadError("The PDF could not be read. Check that it is a valid, unencrypted PDF.", 422, "PDF_UNREADABLE");
    }
    if (!text.trim()) {
      throw new InvoiceUploadError("No selectable text was found. Scanned PDFs are not supported yet; submit a text-based PDF or TXT/CSV file.", 422, "PDF_NO_TEXT");
    }
  } else {
    const validTextMime = extension === ".txt" && mime === "text/plain"
      || extension === ".md" && ["text/markdown", "text/plain"].includes(mime)
      || extension === ".csv" && ["text/csv", "application/csv", "application/vnd.ms-excel", "text/plain"].includes(mime);
    if (!validTextMime) {
      throw new InvoiceUploadError("Use a PDF, TXT, MD, or CSV file with a matching file type.", 415, "UNSUPPORTED_FILE_TYPE");
    }
    text = await file.text();
  }

  const normalized = text.trim();
  if (normalized.length < 20) {
    throw new InvoiceUploadError("The extracted invoice text is too short to process.", 422, "INSUFFICIENT_TEXT");
  }
  if (normalized.length > MAX_INVOICE_TEXT_LENGTH) {
    throw new InvoiceUploadError("Extracted invoice text exceeds the 200 KB processing limit.", 413, "TEXT_TOO_LARGE");
  }
  return normalized;
}

export async function submitSupplierInvoice<T>(
  file: InvoiceUploadFile,
  processText: (text: string, onInvoiceRegistered?: (invoiceId: number) => Promise<void>) => Promise<T>,
  issueTrackingToken: (invoiceId: number) => Promise<string>,
) {
  const text = await extractInvoiceText(file);
  let invoiceId: number | null = null;
  let trackingToken: string | null = null;
  let result: T | null = null;
  let processingError: string | null = null;
  try {
    result = await processText(text, async (id) => {
      invoiceId = id;
      trackingToken = await issueTrackingToken(id);
    });
  } catch (error) {
    if (invoiceId === null || trackingToken === null) throw error;
    processingError = error instanceof Error ? error.message : "Invoice processing requires investigation.";
  }
  if (trackingToken === null && typeof result === "object" && result !== null && "invoice" in result) {
    const invoice = result.invoice;
    if (typeof invoice === "object" && invoice !== null && "id" in invoice && typeof invoice.id === "number") {
      invoiceId = invoice.id;
      trackingToken = await issueTrackingToken(invoice.id);
    }
  }
  return { result, invoiceId, processingError, trackingToken, filename: file.name, fileSize: file.size };
}
