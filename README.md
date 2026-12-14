PayGuard AI 🛡️

AI-Powered Invoice Verification & Automated Payment Protection

PayGuard AI is an intelligent invoice verification and payment automation platform designed to make business transactions safer, faster, and more transparent.

It combines AI-powered invoice extraction, purchase order (PO) verification, automated approval workflows, and blockchain-based payment execution to help businesses prevent invoice fraud, reduce manual reconciliation, and streamline accounts payable operations.

🚀 Overview

Traditional invoice processing often involves manual data entry, repetitive verification, and multiple approval steps. These processes are time-consuming and vulnerable to human error, duplicate invoices, and payment fraud.

PayGuard AI introduces an intelligent verification layer between invoice submission and payment execution.

Suppliers submit invoices through a dedicated portal, while buyers maintain control over invoice verification, approval, and payment authorization.

The core principle: No invoice should be paid without verification.

✨ Key Features

1. AI-Powered Invoice Processing

- Upload invoices in PDF, CSV, or supported text-based formats.
- Extract structured invoice information using AI.
- Automatically identify important fields such as invoice numbers, amounts, supplier information, and purchase order references.
- Reduce manual data entry and processing time.

2. Automated Purchase Order Verification

- Compare extracted invoice information against existing purchase orders.
- Perform six automated purchase order validation checks.
- Identify discrepancies before an invoice reaches payment execution.
- Generate an automated approval decision.

3. Buyer Portal

- Centralized invoice management dashboard.
- Review AI-generated verification results.
- Monitor invoice approval and payment execution status.
- Manage wallet authorization.
- Retry eligible payment executions when sufficient funds become available.

4. Supplier Portal

- Dedicated interface for supplier invoice submissions.
- Upload invoices without connecting a blockchain wallet.
- Receive a tracking token for submitted invoices.
- Track invoice processing and payment status.

5. Blockchain-Based Payment Execution

- Integrates wallet authorization into the buyer workflow.
- Separates invoice verification and approval from payment execution.
- Supports payment status tracking.
- Provides transaction hashes after payment confirmation.

🔄 How It Works

1. Invoice Submission — Supplier uploads an invoice through the Supplier Portal.
2. AI Extraction — PayGuard extracts structured information from the submitted document.
3. PO Verification — Extracted invoice data is checked against the corresponding purchase order.
4. Automated Decision — The system determines whether the invoice passes its verification checks.
5. Buyer Authorization — The buyer maintains control over payment authorization through the Buyer Portal.
6. Payment Execution — Eligible approved invoices proceed through the payment workflow.
7. Reconciliation — Payment status and transaction information are updated for tracking.

🏗️ Architecture

PayGuard AI consists of several interconnected components:

Component| Responsibility
Buyer Portal| Invoice management, review, and wallet authorization
Supplier Portal| Invoice submission and payment tracking
Backend API| Business logic and workflow orchestration
AI Processing| Invoice data extraction and verification
Database| Invoice records, processing states, and reconciliation
Blockchain Integration| Wallet authorization and payment execution

High-Level Workflow

        SUPPLIER
           |
           v
    Supplier Portal
           |
           v
    Invoice Upload
           |
           v
     Backend API
           |
           v
     AI Extraction
           |
           v
    PO Verification
           |
           v
   Automated Decision
           |
           v
      BUYER PORTAL
           |
           v
  Buyer Authorization
           |
           v
  Payment Execution
           |
           v
 Blockchain Transaction
           |
           v
   Reconciliation

🛠️ Technology Stack

Technology| Purpose
TypeScript| Application development
React| Frontend interface
Bun| Runtime and package management
Groq| AI-powered invoice processing
SQLite| Database storage
unpdf| PDF text extraction
Blockchain / EVM| Wallet authorization and payment execution

🔌 API Endpoints

Supplier API

Method| Endpoint| Description
POST| "/api/supplier/invoices"| Submit an invoice
GET| "/api/supplier/invoices/:token"| Track invoice processing status

Supplier tracking uses a hashed access token. The supplier-facing response is restricted to relevant tracking information rather than exposing internal database IDs, wallet addresses, approval details, or raw processing errors.

📄 Supported Invoice Formats

Format| Support
PDF| Supported (maximum 10 MB)
CSV| Supported
TXT| Supported
MD| Supported

PDF text extraction is performed locally using "unpdf". Raw PDF bytes are not sent to the AI provider.

Current limitation: Scanned PDFs requiring OCR are not yet supported.

🔐 Security Considerations

PayGuard AI is designed with separation of responsibilities and controlled access in mind.

- Suppliers can submit invoices without connecting a wallet.
- Supplier tracking uses token-scoped access.
- Internal processing details are not exposed through supplier tracking responses.
- Buyer wallet authorization remains part of the payment workflow.
- Payment transaction hashes are displayed only after confirmed payment.
- Invoice verification and payment execution are separate stages.

📍 Project Status

PayGuard AI is under active development.

Currently implemented:

- [x] Buyer Portal
- [x] Supplier Portal
- [x] Supplier invoice submission
- [x] PDF text extraction
- [x] AI-powered invoice data extraction
- [x] Automated purchase order verification
- [x] Invoice approval decisions
- [x] Supplier invoice tracking
- [x] Buyer wallet authorization workflow
- [x] Payment execution status handling
- [x] Payment retry workflow

Future development:

- [ ] OCR support for scanned invoices
- [ ] Enhanced fraud detection
- [ ] Duplicate invoice detection
- [ ] Expanded accounting and ERP integrations
- [ ] Enhanced payment and reconciliation analytics

💡 Vision

We believe business payments should be intelligent, verifiable, and secure.

PayGuard AI aims to bridge traditional business invoicing with AI and blockchain infrastructure, creating a payment workflow where invoices are verified before money moves.

Verify first. Approve with confidence. Pay securely.

---

PayGuard AI — Making business payments smarter and safer.
