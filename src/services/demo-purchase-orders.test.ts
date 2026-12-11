import { describe, expect, test } from "bun:test";
import { purchaseOrders } from "../invoice/purchase-orders";
import type { Invoice } from "../invoice/invoice-types";
import { evaluatePaymentPolicy } from "./payment-policy";
import { verifyInvoice } from "./verification";

const recipient = "0xf3f0F1d3a5A49425Fd5fb62ff7b2198e755dE806";
const demos: Invoice[] = [
  { supplier: "Acme Software Ltd", invoiceNumber: "INV-PG-DEMO-VIDEO-20261211-01", poNumber: "PO-2026-DEMO-001", amount: "0.25", currency: "tUSD8", recipient, description: "Software development services", dueDate: "2027-01-10" },
  { supplier: "Acme Software Ltd", invoiceNumber: "INV-PG-DEMO-VIDEO-20261211-02", poNumber: "PO-2026-DEMO-002", amount: "0.25", currency: "tUSD8", recipient, description: "Software development services", dueDate: "2027-01-10" },
];
const demo3: Invoice = { supplier: "Acme Software Ltd", invoiceNumber: "INV-PG-DEMO-003", poNumber: "PO-2026-DEMO-003", amount: "0.25", currency: "tUSD8", recipient, description: "Demo purchase of consulting / software services", dueDate: "2027-01-10" };

describe("independent PayGuard video demo purchase orders", () => {
  test("all three demo POs exactly match their invoices and are approved", () => {
    expect(purchaseOrders.filter((po) => po.poNumber.startsWith("PO-2026-DEMO-"))).toEqual([
      { poNumber: "PO-2026-DEMO-001", supplier: "Acme Software Ltd", approvedAmount: "0.25", currency: "tUSD8", recipient, description: "Software development services", status: "approved" },
      { poNumber: "PO-2026-DEMO-002", supplier: "Acme Software Ltd", approvedAmount: "0.25", currency: "tUSD8", recipient, description: "Software development services", status: "approved" },
      { poNumber: "PO-2026-DEMO-003", supplier: "Acme Software Ltd", approvedAmount: "0.25", currency: "tUSD8", recipient, description: "Demo purchase of consulting / software services", status: "approved" },
    ]);
    for (const invoice of [...demos, demo3]) {
      expect(verifyInvoice(invoice)).toMatchObject({ approved: true, checks: { poExists: true, supplierMatches: true, amountMatches: true, currencyMatches: true, recipientMatches: true, poApproved: true }, issues: [] });
    }
  });

  test("both invoices fit autonomous policy with the verified current rolling spend headroom", () => {
    let monthlySpend = "0.35";
    for (const invoice of demos) {
      const verification = verifyInvoice(invoice);
      const policy = evaluatePaymentPolicy({ invoice, verification, isDuplicate: false, monthlySpend });
      expect(policy.decision).toBe("AUTO_APPROVED");
      monthlySpend = (Number(monthlySpend) + Number(invoice.amount)).toFixed(2);
    }
    expect(monthlySpend).toBe("0.85");
  });
});
