# Scientific Document Manager (Zotero Style with Local AI & Collaboration)

An advanced scientific document management system inspired by **Zotero**, designed for researchers, academics, and students. The platform integrates native PDF reading and in-canvas annotations, automated academic metadata extraction (Crossref DOI), Google Drive-style sharing permissions, and a locally hosted **Retrieval-Augmented Generation (RAG) AI Assistant** for grounded document Q&A and 1-click summarization.

---

## 0. Evaluation Overview & Scope

The project implements a Scientific Document Manager with a locally hosted RAG assistant and evaluates the RAG pipeline in four consecutive phases, each starting from the previous phase's choices:

| Phase | Methods compared | Data | Outcome |
| :--- | :--- | :--- | :--- |
| 1. PDF extraction | PyMuPDF (layout / plain), pypdf, pdfminer.six, pdfplumber, GROBID | OHR-Bench (706 docs, 6,916 questions) | PyMuPDF best and fastest (evidence coverage `0.747`, ~2.5 ms/page); GROBID lower (`0.494`). PyMuPDF Layout kept |
| 2. Chunking × embedding | 3 chunkers (`hierarchical`, `fixed_size`, `section_overlap`) × 5 embedders (e5, arctic, ModernBERT, EmbeddingGemma, Qwen3-Embedding) | QASPER `C-RET` (335 papers / 567 questions), `PEERQA-PDF` (107 papers / 288 questions) | `hierarchical` best for every embedder on both datasets (`nDCG@10` `0.703–0.744` on C-RET, `0.705–0.722` on PeerQA); embedders close when paired with it |
| 3. Keyword, fusion, reranking | BM25, RRF, convex hybrid (`0.7` dense + `0.3` BM25), 2 cross-encoders (`ms-marco-MiniLM-L6-v2`, `bge-reranker-v2-m3`) on 4 embedders (29 arms) | `C-RET`, `PEERQA-PDF` | `gemma:convex` selected (`0.744` C-RET, `0.742` PeerQA, ~1 ms fusion cost); `bge-reranker-v2-m3` adds at most `+0.003` / `+0.038` at ~1.5–2 s/query on GPU |
| 4. Answer generation | 5 small LLMs via Ollama, gold evidence vs 4 retrieved pipelines, LLM judge (Claude Opus 5.5, 18,700 answers) | `C-RET` (567 questions), PeerQA (`≤ 181` author-answered questions) | `qwen3:4b` highest supported share with retrieved context (`62.1%` C-RET, `34.8%` PeerQA); `llama3.2:3b` kept as local CPU fallback |

Methods, data, results and limitations are documented in [`eval/README.md`](eval/README.md). The thesis is [`THESIS/DU_AN_CNTT_TOAN_VAN.md`](THESIS/DU_AN_CNTT_TOAN_VAN.md).

### Scope & limitations
1. **Language & domain:** English-only scientific literature (QASPER: NLP/ML papers; PeerQA: reviewer questions on academic papers; OHR-Bench: multi-domain PDFs in Phase 1 only).
2. **Evaluation scope:** Phases 2–4 use QASPER's structured `full_text` for `C-RET` (so `C-RET` retrieval excludes PDF extraction errors), while `PEERQA-PDF` uses PyMuPDF extraction; Phase 4 compares gold evidence against retrieved contexts to separate retrieval from generation.
3. **Hardware:** Phases 2–4 latencies were measured on Kaggle GPUs for relative comparison, whereas the application runs locally on CPU (~16 GB RAM, `llama3.2:3b` fallback) with an optional Kaggle GPU demo server (`demo/kaggle_llm_server.ipynb`).
4. **Groundedness evaluation:** Automatic metrics (`Token F1`, containment proxy) are lexical; the LLM judge was validated on 100 answers labelled by a single human reviewer (`93/100` 3-class agreement).
5. **Proof of concept, not scalable as is:** Everything runs locally on one machine and handles about one answer at a time. A desktop client + shared server model is a future extension, deferred until after the graduation project (see [`docs/design/DEPLOYMENT_PLAN.md`](docs/design/DEPLOYMENT_PLAN.md)).

---

## 1. Core Features

- 📚 **Zotero-style 3-Column Workspace**:
  - **Left Sidebar**: Hierarchical collection folders (nested trees), interactive tags list with hover counters, and default library filters (*Recently Read, My Publications, Duplicates, Trash*).
  - **Center Panel**: High-performance sortable document table, instant search (`Ctrl+F`), and filtering by tags, authors, domains, and color categories.
  - **Right Sidebar**: In-place editable panel managing 22 standardized academic metadata fields.
- ⚡ **Automated Metadata Extraction (DOI & PDF Lookup)**:
  - "Add from DOI" auto-fill via **Crossref REST API** with OpenAlex fallback (Title, Authors, Journal, Publication Year, Abstract).
  - Local PDF layout heuristic extractor on upload (title, authors, abstract, DOI/arXiv ID) for preview and editing; GROBID is optional (`USE_GROBID`, off by default).
- 📑 **Integrated PDF.js Reader & In-Canvas Annotations**:
  - Academic two-column text rendering with high-accuracy TextLayer.
  - In-canvas text highlighting and draggable, boundary-clamped sticky notes.
  - Smooth Ctrl+Scroll zoom, text search in PDF, and sidebar annotation management.
- 👥 **Google Drive-Style Collaboration & Sharing**:
  - User identity managed via JWT authentication (`djangorestframework-simplejwt`) with token rotation and blacklist logout.
  - Document-level and folder-level sharing inheritance with 3 permission tiers enforced by the API: `VIEW` (read, chat, summarize), `COMMENT` (+ annotations), `EDIT` (+ metadata edits); delete, trash, duplicate, reindex and share management are owner-only. There is no sharing UI yet (REST API only).
- 🤖 **Embedded Local RAG AI Assistant**:
  - **Layout-Aware PDF Ingestion**: `PyMuPDF` (`fitz`) section extraction with coordinate sorting and strict typographic heading detection (`strict_headings=True`).
  - **Hierarchical Chunking**: Small-to-Big sentence-bounded child windows (`RAG_CHUNK_SENTENCE_BOUNDS=true`, 150-word / ~200-token budget, overlap 40) linked to parent sections stored in a vectorless companion collection (`chunking_utils.py`, `CHUNKING_STRATEGY=hierarchical`).
  - **Dense Embeddings**: `google/embeddinggemma-300m` via FastEmbed ONNX (768-dim vectors with `MODEL_PREFIX_SPECS`; requires `HF_TOKEN`).
  - **Retrieval & Accurate Mode**: Chat uses convex fusion (`RAG_CHAT_RETRIEVAL_MODE=convex`: `0.7` dense + `0.3` BM25) with parent expansion within a 1,600-token budget; optional `accurate: true` mode rescores the top 30 children with `BAAI/bge-reranker-v2-m3`.
  - **Local Vector Store**: `Qdrant Embedded` (`media/qdrant_db/`) with document-scoped payload filtering.
  - **Refusal threshold**: if the best dense similarity score among the selected contexts is below `RAG_MIN_SIMILARITY_SCORE = 0.30` (calibrated for `embeddinggemma-300m`; `0.80` for `intfloat/e5-small-v2`), the assistant refuses without calling the LLM.
  - **LLM Inference**: `Ollama` running `qwen3:4b` on a Kaggle GPU for live demos (`demo/kaggle_llm_server.ipynb`) with `llama3.2:3b` as the local CPU fallback (`OLLAMA_FALLBACK_URL`); if Ollama is unreachable, the API returns the top retrieved snippets instead.
  - **Interactive Citations**: Answers cite answer-aligned `[Page X]` badges pointing to the matching retrieved passage; clicking a badge smoothly scrolls the PDF viewer directly to the source page.

---

## 2. High-Level Architecture

The system follows a layered architecture: a **React 19 + TypeScript + Vite** client (`frontend/`) communicating over JWT-authenticated REST APIs with a **Django 5 + DRF** backend (`backend/`), backed by **PostgreSQL 16**, **Qdrant Embedded** (`media/qdrant_db/`), local PDF storage (`media/documents/`), and **Ollama** for LLM inference.

For complete UML diagrams, sequence diagrams, 15-table relational ERD, and REST API specifications, refer to [ARCHITECTURE.md](ARCHITECTURE.md).

---

## 3. Development Roadmap & Status

| Phase | Milestone | Status | Key Deliverables |
| :--- | :--- | :---: | :--- |
| **Phase 1** | **Architecture & Specifications** | 🟢 **100% Done** | Requirements, ERD (15 tables), REST API specs, and Qdrant schema documented in [ARCHITECTURE.md](ARCHITECTURE.md). |
| **Phase 2** | **Backend Core & Crossref DOI** | 🟢 **100% Done** | Django 5 setup, 15 models, JWT authentication, Google Drive sharing permissions, Crossref service, Bruno API collection. |
| **Phase 3** | **Frontend UI & PDF Viewer** | 🟢 **100% Done** | React 19 3-column Zotero UI, PDF.js integration, in-canvas annotations, DOI preview modal, collection tree CRUD, and unified runner. |
| **Phase 3.5 - 3.8** | **Full Monorepo Audit & Refactoring** | 🟢 **100% Done** | Security fixes, JWT token blacklist logout, Axios refresh queue, N+1 query optimization, magic byte upload validation (`%PDF-`). |
| **Phase 4.1** | **Midterm Scope Audit & Alignment** | 🟢 **100% Done** | Scope reduction, dropped non-essential features, locked RAG stack (PyMuPDF, Qdrant, Ollama). |
| **Phase 4.2** | **Local RAG Pipeline Implementation** | 🟢 **100% Done** | Hierarchical indexing, `embeddinggemma-300m` + convex retrieval, optional `bge-reranker-v2-m3` accurate mode, `/chat/` and `/summarize/` endpoints, `<AiChatPanel>` with page citations. |
| **Phase 5** | **Evaluation (Phases 1–4) & Thesis** | 🟢 **Done** | Extraction (OHR-Bench), chunking × embedding, hybrid/reranking, and LLM generation + judge validation documented in [`eval/README.md`](eval/README.md); thesis in [`THESIS/DU_AN_CNTT_TOAN_VAN.md`](THESIS/DU_AN_CNTT_TOAN_VAN.md). |

---

## 4. Quick Start Guide

For comprehensive setup prerequisites, database configuration, environment variables, and troubleshooting, please read:  
👉 **[SETUP.md](SETUP.md)**

### Summary Commands:

#### 1. Local AI Setup (Ollama & Models):
```bash
# Install Ollama:
# - Windows: winget install Ollama.Ollama   (or download from https://ollama.com/download)
# - macOS:   brew install ollama            (or download from https://ollama.com/download)
# - Linux:
curl -fsSL https://ollama.com/install.sh | sh

# Start Ollama if not already running in the background:
ollama serve

# Pull the primary LLM (Qwen3 4B) and lightweight backup (Llama 3.2 3B if PC is too slow):
ollama pull qwen3:4b-instruct-2507-q4_K_M
ollama pull llama3.2:3b
```
Ollama API runs at: `http://localhost:11434/`

#### 2. Backend Setup (Django REST API):
```bash
cd backend
python -m venv venv
.\venv\Scripts\activate          # Windows PowerShell (or source venv/bin/activate on macOS/Linux)
pip install -r requirements.txt
Copy-Item .env.example .env      # Configure DB_PASSWORD in .env
python manage.py migrate
python manage.py test apps.documents.tests apps.users.tests
python manage.py runserver
```
Backend runs at: `http://127.0.0.1:8000/`

#### 3. Frontend Setup (React 19 + Vite):
```bash
cd frontend
npm install
npm run build                    # Verify production build
npm run dev
```
Frontend runs at: `http://localhost:5173/`

#### 4. Run Everything with One Command:
```bash
# In the repository root:
npm start
```
