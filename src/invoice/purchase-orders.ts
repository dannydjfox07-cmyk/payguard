export interface PurchaseOrder {
  poNumber: string;
  supplier: string;
  approvedAmount: string;
  currency: string;
  recipient: string;
  description: string;
  status: "approved" | "cancelled" | "completed";
}

export const purchaseOrders: PurchaseOrder[] = [
  {
    poNumber: "PO-2026-0042",
    supplier: "Acme Software Ltd",
    approvedAmount: "1.25",
    currency: "tUSD8",
    recipient: "0xf3f0F1d3a5A49425Fd5fb62ff7b2198e755dE806",
    description: "Software development services",
    status: "approved",
  },
  {
    poNumber: "PO-2026-TEST-001",
    supplier: "Acme Software Ltd",
    approvedAmount: "0.25",
    currency: "tUSD8",
    recipient: "0xf3f0F1d3a5A49425Fd5fb62ff7b2198e755dE806",
    description: "Software development services",
    status: "approved",
  },
  {
    poNumber: "PO-2026-DEMO-001",
    supplier: "Acme Software Ltd",
    approvedAmount: "0.25",
    currency: "tUSD8",
    recipient: "0xf3f0F1d3a5A49425Fd5fb62ff7b2198e755dE806",
    description: "Software development services",
    status: "approved",
  },
  {
    poNumber: "PO-2026-DEMO-002",
    supplier: "Acme Software Ltd",
    approvedAmount: "0.25",
    currency: "tUSD8",
    recipient: "0xf3f0F1d3a5A49425Fd5fb62ff7b2198e755dE806",
    description: "Software development services",
    status: "approved",
  },
  {
    poNumber: "PO-2026-DEMO-003",
    supplier: "Acme Software Ltd",
    approvedAmount: "0.25",
    currency: "tUSD8",
    recipient: "0xf3f0F1d3a5A49425Fd5fb62ff7b2198e755dE806",
    description: "Demo purchase of consulting / software services",
    status: "approved",
  },
];
