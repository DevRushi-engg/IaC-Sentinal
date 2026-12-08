# 🛡️ IaC Sentinal — AI-Assisted Terraform Infrastructure Drift Detection & Human-Approved Remediation

[![Python 3.11+](https://img.shields.io/badge/python-3.11+-blue.svg)](https://www.python.org/downloads/)
[![Next.js 16.5](https://img.shields.io/badge/next.js-16.5-black.svg)](https://nextjs.org/)
[![FastAPI](https://img.shields.io/badge/FastAPI-0.110+-green.svg)](https://fastapi.tiangolo.com/)
[![Terraform 1.5+](https://img.shields.io/badge/terraform-1.5+-purple.svg)](https://www.terraform.io/)
[![AWS Free Tier](https://img.shields.io/badge/AWS-EC2%20%7C%20S3%20%7C%20DynamoDB-orange.svg)](https://aws.amazon.com/)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

> *"When Reality Drifts from the Plan, Pull It Back into Line."*

**IaC Sentinal** is an enterprise-grade, human-in-the-loop DevOps automation platform. It continuously detects when live AWS cloud infrastructure drifts out-of-band away from the Terraform manifests describing it, diagnoses root causes using LLM reasoning (**Google Gemini 2.5 Flash** / OpenAI GPT-4o / Offline Mock), synthesizes minimal corrective HCL patches, deterministically validates changes in ephemeral sandboxes, and opens reviewable **GitHub Pull Requests** with idempotency guarantees.

---

## 🌐 Live Production Deployment

| Component | Live URL | Infrastructure |
| :--- | :--- | :--- |
| **IaC Sentinal Mission Control (UI)** | [**https://iac-sentinal.vercel.app**](https://iac-sentinal.vercel.app) | Vercel Global Edge (Next.js 16.5.1) |
| **IaC Sentinal API + Terraform Engine** | [**https://api.52.73.115.124.sslip.io/health**](https://api.52.73.115.124.sslip.io/health) | AWS EC2 (`us-east-1`) + Caddy HTTPS + SQLite |
| **VaultDrop Target SaaS (Monitored App)** | [**https://vaultdrop.52.73.115.124.sslip.io**](https://vaultdrop.52.73.115.124.sslip.io) | AWS EC2 + S3 + DynamoDB ([`DevRushi-engg/vaultdrop`](https://github.com/DevRushi-engg/vaultdrop)) |

---

## 🎬 Live Demo & Telemetry Walkthrough

https://github.com/user-attachments/assets/7b80a17f-9404-4d4a-9f21-d67e3855942a

> 📺 **End-to-End Walkthrough**: Real-time telemetry streaming, plan ingestion, AI root-cause diagnosis, automated sandbox validation, and GitHub PR creation.

---

## 📸 Mission Control Interface

| 🖥️ Tactical Mission Control Dashboard |
| :---: |
| ![IaC Sentinal Mission Control Dashboard](assets/dashboard_preview.png) |

| ⚡ 6-Stage Deterministic Pipeline Orchestrator |
| :---: |
| ![IaC Sentinal Pipeline Orchestrator](assets/pipeline_preview.png) |

---

## 🔑 Core Design Principle

$$\text{The LLM Proposes} \longrightarrow \text{Terraform Validates} \longrightarrow \text{GitHub Reviews} \longrightarrow \text{A Human Approves}$$

> ⚠️ **IaC Sentinal never silently modifies production infrastructure.** Every remediation requires deterministic syntax validation, destructive drop guardrails (`QUARANTINED`), and explicit human engineer approval before merge.

---

## 🏛️ Hybrid Cloud Architecture (Vercel + AWS EC2)

```text
+-----------------------------------------------------------------------------------------+
|                   1. FRONTEND: MISSION CONTROL WEB UI (VERCEL EDGE)                     |
|                        Next.js 16.5.1 (App Router) + Tailwind CSS                       |
|      https://iac-sentinal.vercel.app — Dashboard, Live Terminal, Diffs & Policies       |
+-----------------------------------------------------------------------------------------+
                                           ▲
                                           │ HTTPS REST + WSS WebSockets (+ Polling Fallback)
                                           ▼
+-----------------------------------------------------------------------------------------+
|                2. BACKEND & ENGINE: AWS EC2 + CADDY HTTPS (us-east-1)                   |
|                 FastAPI + Uvicorn + Terraform CLI + SQLite (logs/iac_sentinal.db)       |
|      https://api.52.73.115.124.sslip.io — Orchestration, Live AWS Scan & Audit DB       |
+-----------------------------------------------------------------------------------------+
         │                                                                      │
         │ Runs `terraform plan` against live AWS                               │ Commits & Opens PR
         ▼                                                                      ▼
+------------------------------------------+                  +---------------------------+
|   3. MONITORED TARGET: VAULTDROP SAAS    |                  |     4. GITHUB REST API    |
|   https://vaultdrop.52.73.115.124.sslip.io|                 |  DevRushi-engg/vaultdrop  |
|   AWS S3 · DynamoDB · VPC Security Group |                  |  Branch · Commit · PR     |
+------------------------------------------+                  +---------------------------+
```

---

## 🚀 Key Features

* **1-Click Live AWS Drift Scanning (`POST /api/pipeline/scan-target`)**:
  * Executes `terraform plan` and `terraform show -json` directly against live AWS resources in the target SaaS workspace (`/opt/vaultdrop-saas/terraform`).
* **Real GitHub Branch, Commit & PR Automation**:
  * Fetches the target repo's `.tf` files, creates a deterministic branch (`iac-sentinal/drift-<fingerprint>`), commits the validated HCL fix via GitHub REST API, and opens a real Pull Request—while suppressing duplicate PRs for identical drift signatures.
* **Real-time Mission Control UI**:
  * **System Parity Beacon & Bento KPIs**: Live readouts for *Audits Executed*, *Drifted Assets*, *Critical Blocks*, and *Synthesized PRs*.
  * **Pipeline Orchestrator**: Supports **Live AWS / Target Repo Scan**, **Raw Plan JSON Upload**, and **Bundled Test Fixtures** with live WebSockets + automatic polling fallback.
  * **Mobile-Responsive Navigation**: Full mobile drawer and inline confirmation/error banners.
* **Deterministic Risk & Quarantine Guardrails**:
  * Automatically classifies drift (`LOW`, `MEDIUM`, `HIGH`, `CRITICAL`).
  * Any `delete` or `replace` action triggers **`QUARANTINED`**, halting PR creation and escalating to human engineers without corrupting `.tf` files.
* **Persistent SQLite Telemetry & Audit Trail**:
  * Thread-safe WAL-mode SQLite store (`logs/iac_sentinal.db`) + structured JSONL audit logging (`logs/meridian_audit.jsonl`).
* **Multi-Provider AI Reasoning**:
  * Supports **Google Gemini 2.5 Flash**, **OpenAI GPT-4o**, and offline **Deterministic Mock** mode. The LLM never receives AWS credentials.

---

## 🎯 Target SaaS Showcase: VaultDrop (`DevRushi-engg/vaultdrop`)

To demonstrate **IaC Sentinal** managing real cloud infrastructure, we built and deployed **VaultDrop**—a live AWS-backed team file vault:
* **Live App:** [https://vaultdrop.52.73.115.124.sslip.io](https://vaultdrop.52.73.115.124.sslip.io)
* **AWS Resources (100% Free Tier, `us-east-1`):**
  * **Amazon S3 (`vaultdrop-storage-189761005684`)**: Object storage with versioning and public access block.
  * **Amazon DynamoDB (`vaultdrop-file-metadata`)**: Serverless `PAY_PER_REQUEST` audit metadata table.
  * **AWS VPC & Security Group (`vaultdrop-app-sg`)**: Strict HTTPS (`443`) ingress policy.

### Quick Live Demo Flow
1. Open **VaultDrop** and upload a file to verify live AWS S3 + DynamoDB storage.
2. Introduce out-of-band drift in AWS (e.g., modify an S3 bucket tag or add a Security Group rule in the AWS Console).
3. Open **IaC Sentinal** (`/pipeline`), select **`LIVE AWS / TARGET REPO SCAN`** with **Google Gemini 2.5 Flash**, and click **`START RECONCILIATION`**.
4. Inspect the AI root-cause diagnosis, sandbox `terraform validate` pass, and the generated GitHub Pull Request on `DevRushi-engg/vaultdrop`.
5. Run the **`delete_plan.json`** fixture to demonstrate destructive drift **`QUARANTINED`** protection.

---

## 📁 Repository Structure

```text
IaC-Sentinal/
├── frontend/                   # Next.js 16.5.1 Web Application (Vercel)
│   ├── app/                    # App Router pages (Dashboard, Pipeline, Reports, Settings)
│   ├── components/             # Navbar (with mobile drawer), Badges, StatusDot
│   └── lib/                    # API client (EC2/local routing) & TypeScript types
├── api/                        # FastAPI Backend Layer (AWS EC2)
│   ├── main.py                 # FastAPI entrypoint, CORS & WebSocket handlers
│   ├── index.py                # Serverless ASGI entrypoint
│   ├── store.py                # Thread-safe SQLite run history & stats store
│   ├── websocket.py            # WebSocket connection manager
│   ├── schemas.py              # Pydantic request/response models
│   └── routes/                 # pipeline (incl. /scan-target), drift, reports, config, upload
├── src/                        # Core Deterministic Python Engine
│   ├── main.py                 # CLI orchestrator
│   ├── config.py               # Environment & risk policy configuration
│   ├── plan_parser.py          # Terraform plan JSON parser
│   ├── drift_detector.py       # Risk matrix classifier & SHA256 fingerprinting
│   ├── drift_model.py          # Core Pydantic data models
│   ├── llm_analyzer.py         # Gemini / OpenAI / Mock AI reasoning
│   ├── patch_generator.py      # Ephemeral /tmp sandbox & in-place HCL patcher
│   ├── validator.py            # terraform fmt/validate & destructive guardrails
│   ├── github_manager.py       # GitHub branch, commit, PR & duplicate suppression
│   ├── audit_logger.py         # Structured JSONL audit logger
│   └── exceptions.py           # Domain exceptions
├── terraform/                  # Reference Terraform configuration
├── tests/                      # 41 Automated Unit, API & E2E Tests
│   ├── fixtures/               # Plan JSON test fixtures
│   ├── test_store.py           # SQLite persistence & concurrency tests
│   ├── test_github_manager.py  # GitHub branch/commit/PR & guardrail tests
│   ├── test_pipeline_api.py    # FastAPI /scan-target & config tests
│   └── test_*.py               # Parser, detector, LLM, patcher, validator, E2E tests
├── vercel.json                 # Vercel multi-service configuration
├── package.json                # Root npm script runner
└── requirements.txt            # Python dependencies
```

---

## ⚡ Local Setup & Development

### 1. Prerequisites
* Python 3.11+
* Node.js 20+ & npm
* Terraform CLI (1.5+)

### 2. Installation & Environment

```bash
git clone https://github.com/DevRushi-engg/IaC-Sentinal.git
cd IaC-Sentinal

# Python virtual environment
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt

# Frontend dependencies
npm --prefix frontend install
```

Create a local `.env` file (gitignored):

```env
AWS_ACCESS_KEY_ID=your_aws_access_key
AWS_SECRET_ACCESS_KEY=your_aws_secret_key
AWS_DEFAULT_REGION=us-east-1

GITHUB_TOKEN=your_github_pat
TARGET_GITHUB_TOKEN=your_target_repo_pat
GITHUB_REPOSITORY=DevRushi-engg/vaultdrop
GITHUB_BASE_BRANCH=main
MERIDIAN_TERRAFORM_DIR=/path/to/vaultdrop-saas/terraform

LLM_PROVIDER=gemini
GEMINI_API_KEY=your_gemini_api_key
```

### 3. Launch Locally

**Terminal 1 (Backend API):**
```bash
source .venv/bin/activate
uvicorn api.main:app --host 0.0.0.0 --port 8000
```

**Terminal 2 (Frontend UI):**
```bash
npm run dev
```

* 🖥️ **Web Interface:** [http://localhost:3000](http://localhost:3000)
* 📖 **API Docs (Swagger):** [http://localhost:8000/docs](http://localhost:8000/docs)

---

## 🧪 Running Tests & CLI

```bash
# Run automated test suite (41 tests)
source .venv/bin/activate
pytest -v

# Run direct CLI pipeline
python src/main.py --plan-json tests/fixtures/update_plan.json --dry-run
python src/main.py --plan-json tests/fixtures/delete_plan.json
```

---

## 🔒 Security & Safety Guarantees

1. **Zero Cloud Access for AI**: The LLM never receives AWS credentials, session tokens, or direct cloud access.
2. **Ephemeral Sandbox Protection**: Path-traversal attempts (`../`) are blocked; candidate patches only touch temporary `/tmp/meridian_tf_*` directories.
3. **Never `apply` Automatically**: Human review is mandatory. All code modifications arrive as reviewable GitHub Pull Requests.
4. **Deterministic Gatekeeper**: AI output must pass syntax and destructive-drop validation before any Git branch or PR is created.

---

## 📄 License
This project is licensed under the MIT License — see [LICENSE](LICENSE) for details.
