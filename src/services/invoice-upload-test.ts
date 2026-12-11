import { extractInvoiceText, InvoiceUploadError, MAX_INVOICE_FILE_BYTES, submitSupplierInvoice, type InvoiceUploadFile } from "./invoice-upload.ts";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function pdfWithText(text: string): Uint8Array {
  const stream = `BT /F1 12 Tf 72 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${new TextEncoder().encode(stream).length} >>\nstream\n${stream}\nendstream`,
  ];
  let document = "%PDF-1.4\n";
  const offsets = [0];
  for (let index = 0; index < objects.length; index++) {
    offsets.push(new TextEncoder().encode(document).length);
    document += `${index + 1} 0 obj\n${objects[index]}\nendobj\n`;
  }
  const xrefOffset = new TextEncoder().encode(document).length;
  document += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets.slice(1)) document += `${String(offset).padStart(10, "0")} 00000 n \n`;
  document += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF`;
  return new TextEncoder().encode(document);
}

function upload(name: string, type: string, bytes: Uint8Array, text = "") : InvoiceUploadFile {
  return {
    name, type, size: bytes.length,
    arrayBuffer: async () => bytes.slice().buffer as ArrayBuffer,
    text: async () => text,
  };
}

async function expectUploadError(run: () => Promise<unknown>, code: string) {
  try { await run(); } catch (error) {
    assert(error instanceof InvoiceUploadError && error.code === code, `Expected upload error ${code}.`);
    return;
  }
  throw new Error(`Expected upload error ${code}.`);
}

async function main() {
  const validPdf = upload("invoice.pdf", "application/pdf", pdfWithText("Invoice number INV-TEST amount 125.00 tUSD8"));
  const extracted = await extractInvoiceText(validPdf);
  assert(extracted.includes("INV-TEST"), "PDF text should be extracted before invoice processing.");
  const csvText = "supplier,invoice,total\nExample Ltd,INV-CSV-1,42.00";
  assert((await extractInvoiceText(upload("invoice.csv", "text/csv", new TextEncoder().encode(csvText), csvText))).includes("INV-CSV-1"), "CSV invoice text should remain supported.");

  await expectUploadError(() => extractInvoiceText(upload("invoice.pdf", "text/plain", pdfWithText("Some invoice content long enough"))), "UNSUPPORTED_FILE_TYPE");
  await expectUploadError(() => extractInvoiceText(upload("invoice.txt", "application/pdf", new TextEncoder().encode("This is an invoice with enough text"))), "UNSUPPORTED_FILE_TYPE");
  await expectUploadError(() => extractInvoiceText(upload("broken.pdf", "application/pdf", new TextEncoder().encode("not a PDF"))), "PDF_UNREADABLE");
  await expectUploadError(() => extractInvoiceText(upload("empty.pdf", "application/pdf", pdfWithText(""))), "PDF_NO_TEXT");
  await expectUploadError(() => extractInvoiceText({ ...validPdf, size: MAX_INVOICE_FILE_BYTES + 1 }), "FILE_TOO_LARGE");

  let passedText = "";
  let tokenInvoiceId = 0;
  const submission = await submitSupplierInvoice(
    validPdf,
    async (text, onInvoiceRegistered) => { passedText = text; await onInvoiceRegistered?.(71); return { invoice: { id: 71 }, paymentDecision: "HUMAN_REVIEW" }; },
    async (invoiceId) => { tokenInvoiceId = invoiceId; return "tracking-token"; },
  );
  assert(passedText.includes("INV-TEST"), "Invoice submission should pass extracted text to the existing processor.");
  assert(tokenInvoiceId === 71 && submission.trackingToken === "tracking-token", "A saved invoice should receive a tracking token.");
  const interrupted = await submitSupplierInvoice(
    validPdf,
    async (_text, onInvoiceRegistered) => { await onInvoiceRegistered?.(72); throw new Error("Processor stopped after registration."); },
    async () => "recovery-tracking-token",
  );
  assert(interrupted.invoiceId === 72 && interrupted.trackingToken === "recovery-tracking-token" && !!interrupted.processingError, "A registered invoice should remain trackable if later processing stops.");
  console.log("Invoice upload tests passed: PDF extraction, invalid MIME/extensions, empty PDF, size limit, and supplier submission.");
}

await main();
