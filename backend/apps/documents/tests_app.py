"""
Application-layer tests for the RAG HTTP contract, ingestion queue, metadata handling and
startup recovery. Everything that would load an embedding model or call Ollama is mocked.

Run with:  python manage.py test apps.documents.tests_app
"""
import os
import queue
import tempfile
import threading
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

from django.contrib.auth import get_user_model
from django.core.files.uploadedfile import SimpleUploadedFile
from django.core.management import call_command
from django.test import SimpleTestCase, TestCase, override_settings
from rest_framework import status
from rest_framework.test import APIClient

from .apps import _should_run_startup_recovery, recover_stuck_documents
from .models import Annotation, Document, DocumentShare, Note, RelatedDocument, Tag
from .services import webhook_service
from .services.pdf_metadata_service import apply_pdf_metadata_to_document, is_raw_title

User = get_user_model()

PDF_BYTES = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF"


class _MediaTestCase(TestCase):
    """Isolates uploaded files in a temporary MEDIA_ROOT and mocks background ingestion."""

    def setUp(self):
        self._media = tempfile.TemporaryDirectory()
        self._override = override_settings(MEDIA_ROOT=self._media.name)
        self._override.enable()
        self.trigger_patch = patch("apps.documents.views.trigger_rag_ingestion")
        self.trigger = self.trigger_patch.start()
        self.client = APIClient()
        self.owner = User.objects.create_user(username="app_owner", email="o@univ.edu", password="pw123456")
        self.client.force_authenticate(user=self.owner)

    def tearDown(self):
        self.trigger_patch.stop()
        self._override.disable()
        self._media.cleanup()
        super().tearDown()

    def _doc_with_file(self, title="Paper", rag_status="INDEXED", name="paper.pdf"):
        doc = Document.objects.create(owner=self.owner, title=title, rag_status=rag_status)
        doc.file.save(name, SimpleUploadedFile(name, PDF_BYTES), save=True)
        return doc


class ChatSummarizeContractTests(_MediaTestCase):
    def setUp(self):
        super().setUp()
        self.doc = self._doc_with_file()

    def _chat(self, payload):
        return self.client.post(f"/api/v1/documents/{self.doc.id}/chat/", payload, format="json")

    def _summarize(self):
        return self.client.post(f"/api/v1/documents/{self.doc.id}/summarize/", {}, format="json")

    def test_409_while_indexing(self):
        Document.objects.filter(id=self.doc.id).update(rag_status="INDEXING")
        with patch("apps.documents.views.query_document") as q, \
             patch("apps.documents.views.summarize_document") as s:
            for resp in (self._chat({"question": "What is it?"}), self._summarize()):
                self.assertEqual(resp.status_code, status.HTTP_409_CONFLICT)
                self.assertEqual(resp.data, {"code": "indexing", "detail": "Document is still being indexed."})
            q.assert_not_called()
            s.assert_not_called()

    def test_question_required(self):
        with patch("apps.documents.views.query_document") as q:
            for payload in ({}, {"question": ""}, {"question": "   "}, {"question": 42}):
                resp = self._chat(payload)
                self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST, payload)
                self.assertEqual(resp.data["code"], "question_required")
            q.assert_not_called()

    def test_question_too_long(self):
        with patch("apps.documents.views.query_document") as q:
            resp = self._chat({"question": "x" * 2001})
            self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)
            self.assertEqual(resp.data["code"], "question_too_long")
            q.assert_not_called()

            q.return_value = {"answer": "ok", "sources": []}
            self.assertEqual(self._chat({"question": "x" * 2000}).status_code, status.HTTP_200_OK)

    def test_success_passes_through_unchanged(self):
        answer = {"answer": "A", "sources": [{"page": 2}], "model": "llama3.2:3b", "extra": 1}
        summary = {"summary": "S", "sources": []}
        with patch("apps.documents.views.query_document", return_value=answer) as q, \
             patch("apps.documents.views.summarize_document", return_value=summary):
            resp = self._chat({"question": "  What?  "})
            self.assertEqual(resp.status_code, status.HTTP_200_OK)
            self.assertEqual(resp.data, answer)
            self.assertEqual(q.call_args.args[2], "What?")
            resp = self._summarize()
            self.assertEqual(resp.status_code, status.HTTP_200_OK)
            self.assertEqual(resp.data, summary)

    def test_rag_exception_returns_structured_500(self):
        with patch("apps.documents.views.query_document", side_effect=RuntimeError("qdrant locked")), \
             patch("apps.documents.views.summarize_document", side_effect=RuntimeError("ollama down")), \
             self.assertLogs("apps.documents.views", level="ERROR"):
            for resp in (self._chat({"question": "What?"}), self._summarize()):
                self.assertEqual(resp.status_code, status.HTTP_500_INTERNAL_SERVER_ERROR)
                self.assertEqual(resp.data["code"], "rag_error")
                self.assertTrue(resp.data["detail"])
                self.assertNotIn("qdrant", resp.data["detail"])

    def test_viewer_can_still_chat_outsider_cannot(self):
        viewer = User.objects.create_user(username="app_viewer", email="app_viewer@univ.edu", password="pw123456")
        outsider = User.objects.create_user(username="app_outsider", email="app_outsider@univ.edu", password="pw123456")
        DocumentShare.objects.create(document=self.doc, shared_with_user=viewer, permission="VIEW")
        with patch("apps.documents.views.query_document", return_value={"answer": "ok"}):
            self.client.force_authenticate(user=viewer)
            self.assertEqual(self._chat({"question": "Q"}).status_code, status.HTTP_200_OK)
            self.client.force_authenticate(user=outsider)
            self.assertEqual(self._chat({"question": "Q"}).status_code, status.HTTP_404_NOT_FOUND)


class ReindexContractTests(_MediaTestCase):
    def _reindex(self, doc, payload=None):
        return self.client.post(f"/api/v1/documents/{doc.id}/reindex/", payload or {}, format="json")

    def test_invalid_strategy_rejected_before_cache_eviction(self):
        doc = self._doc_with_file()
        with patch("apps.documents.views.evict_rag_instance") as view_evict, \
             patch("apps.documents.services.rag_service.evict_rag_instance") as svc_evict, \
             patch("apps.documents.views.reindex_document") as reindex:
            resp = self._reindex(doc, {"strategy": "semantic"})
        self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertEqual(resp.data["code"], "invalid_strategy")
        view_evict.assert_not_called()
        svc_evict.assert_not_called()
        reindex.assert_not_called()
        doc.refresh_from_db()
        self.assertEqual(doc.rag_status, "INDEXED")

    def test_no_file(self):
        doc = Document.objects.create(owner=self.owner, title="Metadata only")
        with patch("apps.documents.views.reindex_document") as reindex:
            resp = self._reindex(doc)
        self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertEqual(resp.data["code"], "no_file")
        reindex.assert_not_called()

    def test_success_sets_indexed_and_reports_chunks(self):
        doc = self._doc_with_file(rag_status="FAILED")
        seen_status = []

        def fake_reindex(doc_id, file_path, strategy=None):
            seen_status.append(Document.objects.get(id=doc_id).rag_status)
            return SimpleNamespace(documents=[object()] * 7)

        with patch("apps.documents.views.reindex_document", side_effect=fake_reindex) as reindex:
            resp = self._reindex(doc, {"strategy": "section_overlap"})
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.assertEqual(resp.data["status"], "INDEXED")
        self.assertEqual(resp.data["chunks"], 7)
        self.assertEqual(seen_status, ["INDEXING"])
        self.assertEqual(reindex.call_args.kwargs["strategy"], "section_overlap")
        doc.refresh_from_db()
        self.assertEqual(doc.rag_status, "INDEXED")

    def test_failure_sets_failed(self):
        doc = self._doc_with_file()
        for outcome in ({"return_value": None}, {"side_effect": RuntimeError("boom")}):
            with patch("apps.documents.views.reindex_document", **outcome), \
                 self.assertLogs("apps.documents.views", level="ERROR"):
                resp = self._reindex(doc, {"strategy": "hierarchical"})
            self.assertEqual(resp.status_code, status.HTTP_500_INTERNAL_SERVER_ERROR)
            self.assertEqual(resp.data, {"status": "FAILED", "code": "reindex_failed"})
            doc.refresh_from_db()
            self.assertEqual(doc.rag_status, "FAILED")


class IngestionTriggerTests(_MediaTestCase):
    def test_duplicate_triggers_ingestion_for_clone(self):
        doc = self._doc_with_file()
        resp = self.client.post(f"/api/v1/documents/{doc.id}/duplicate/")
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)
        clone = Document.objects.get(id=resp.data["id"])
        self.assertEqual(clone.rag_status, "PENDING")
        self.trigger.assert_called_once()
        kwargs = self.trigger.call_args.kwargs
        self.assertEqual(kwargs["document_id"], clone.id)
        self.assertEqual(kwargs["file_path"], clone.file.path)

    def test_duplicate_without_file_does_not_trigger(self):
        doc = Document.objects.create(owner=self.owner, title="No PDF")
        resp = self.client.post(f"/api/v1/documents/{doc.id}/duplicate/")
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)
        self.trigger.assert_not_called()

    def test_file_replacement_resets_pending_and_reingests(self):
        doc = self._doc_with_file()
        with patch("apps.documents.views.evict_rag_instance") as evict:
            resp = self.client.patch(
                f"/api/v1/documents/{doc.id}/",
                {"file": SimpleUploadedFile("v2.pdf", PDF_BYTES + b" v2", content_type="application/pdf")},
                format="multipart",
            )
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        doc.refresh_from_db()
        self.assertEqual(doc.rag_status, "PENDING")
        evict.assert_called_once_with(doc.id)
        self.trigger.assert_called_once()
        self.assertEqual(self.trigger.call_args.kwargs["file_path"], doc.file.path)

    def test_metadata_edit_does_not_reingest(self):
        doc = self._doc_with_file()
        resp = self.client.patch(f"/api/v1/documents/{doc.id}/", {"title": "Renamed"}, format="json")
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.trigger.assert_not_called()
        doc.refresh_from_db()
        self.assertEqual(doc.rag_status, "INDEXED")


class UploadTitleTests(_MediaTestCase):
    EXTRACTED = {"title": "Extracted From PDF", "authors": ["Ada Lovelace"]}

    def test_confirmed_title_is_not_overwritten(self):
        doc = self._doc_with_file(title="Title The User Confirmed", name="scan_0042.pdf")
        with patch("apps.documents.services.pdf_metadata_service.extract_metadata_from_pdf",
                   return_value=dict(self.EXTRACTED)):
            apply_pdf_metadata_to_document(doc)
        doc.refresh_from_db()
        self.assertEqual(doc.title, "Title The User Confirmed")

    def test_raw_filename_title_is_replaced(self):
        doc = self._doc_with_file(title="scan_0042", name="scan_0042.pdf")
        with patch("apps.documents.services.pdf_metadata_service.extract_metadata_from_pdf",
                   return_value=dict(self.EXTRACTED)):
            apply_pdf_metadata_to_document(doc)
        doc.refresh_from_db()
        self.assertEqual(doc.title, "Extracted From PDF")

    def test_is_raw_title(self):
        self.assertTrue(is_raw_title("", "documents/x.pdf"))
        self.assertTrue(is_raw_title("1706.03762v7", None))
        self.assertTrue(is_raw_title("Untitled Document", None))
        self.assertTrue(is_raw_title("my_paper", "documents/my_paper.pdf"))
        self.assertTrue(is_raw_title("my_paper.pdf", "documents/my_paper_AbC1234.pdf"))
        self.assertFalse(is_raw_title("Deep", "documents/Deep_learning.pdf"))
        self.assertFalse(is_raw_title("Attention Is All You Need", "documents/1706.03762v7.pdf"))

    def test_upload_with_previewed_metadata_skips_second_extraction(self):
        with patch("apps.documents.views.apply_pdf_metadata_to_document") as apply_meta:
            resp = self.client.post("/api/v1/documents/", {
                "title": "Confirmed In Upload Modal",
                "author_names": ["Ada Lovelace"],
                "file": SimpleUploadedFile("upload.pdf", PDF_BYTES, content_type="application/pdf"),
            }, format="multipart")
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)
        apply_meta.assert_not_called()
        self.trigger.assert_called_once()
        self.assertEqual(Document.objects.get(id=resp.data["id"]).title, "Confirmed In Upload Modal")

    def test_upload_without_metadata_still_extracts(self):
        with patch("apps.documents.views.apply_pdf_metadata_to_document") as apply_meta:
            resp = self.client.post("/api/v1/documents/", {
                "title": "raw_upload",
                "file": SimpleUploadedFile("raw_upload.pdf", PDF_BYTES, content_type="application/pdf"),
            }, format="multipart")
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)
        apply_meta.assert_called_once()
        self.trigger.assert_called_once()

    def test_upload_with_overlong_extracted_names_succeeds(self):
        # Extracted keywords/authors can contain whole paragraphs; they used to fail in the
        # database (HTTP 500, no message) and leave an orphan document behind.
        junk = "Vietnam\nAbstract:\nOptical Character Recognition " + "x" * 400
        resp = self.client.post("/api/v1/documents/", {
            "title": "Paper With Junk Metadata",
            "author_names": ["Ada Lovelace", "A" * 400 + " " + "B" * 400, "  "],
            "tag_names": ["OCR", junk, "OCR"],
            "domain_names": [junk],
            "file": SimpleUploadedFile("junk.pdf", PDF_BYTES, content_type="application/pdf"),
        }, format="multipart")
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED, resp.data)
        doc = Document.objects.get(id=resp.data["id"])
        tags = list(doc.tags.values_list("name", flat=True))
        self.assertEqual(len(tags), 2)
        self.assertTrue(all(len(t) <= 100 and "\n" not in t for t in tags))
        self.assertEqual(doc.authors.count(), 2)

    def test_keyword_block_stops_before_abstract(self):
        from apps.documents.data_extractor.manual_pdf_parser import extract_keywords
        text = ("Keywords: OCR, Vietnamese Document Analysis, Handwriting recognition\n"
                "Posted Date: July 7th, 2026\nDOI: https://doi.org/10.1/x\n\n"
                "Abstract: Optical Character Recognition (OCR) is an important technology, "
                "however Vietnamese OCR remains challenging because of diacritics, blur, "
                "low resolution and compression.\n1. INTRODUCTION\n")
        self.assertEqual(extract_keywords(text), ["OCR", "Vietnamese Document Analysis", "Handwriting recognition"])

    def test_layout_text_helpers(self):
        from apps.documents.data_extractor import manual_pdf_parser as mp
        self.assertEqual(mp._fix_accents("Gr¨onroos and Bok´anyi, Artiﬁcial"), "Grönroos and Bokányi, Artificial")
        self.assertEqual(mp._join_title_lines(["Large Lan-", "guage Models"]), "Large Language Models")
        self.assertEqual(mp._join_title_lines(["A Pre-", "trained Model"]), "A Pre-trained Model")
        self.assertEqual(mp._smart_title_case("LORA: LOW-RANK ADAPTATION OF LARGE LANGUAGE MODELS"),
                         "LORA: Low-Rank Adaptation of Large Language Models")
        self.assertTrue(mp._looks_like_name("Jan von Cosel"))
        self.assertTrue(mp._AFFILIATION_RE.search("Research Article"))
        self.assertFalse(mp._looks_like_name("II. Fabrication"))
        self.assertIsNone(mp._plausible_metadata_title("c6_thermalspec_thf_2.eps"))

    def test_online_enrichment_only_for_the_same_paper(self):
        from django.test import override_settings
        from apps.documents.data_extractor import data_extractor as de
        local = {"title": "Attention Is All You Need", "authors": ["Ashish Vaswani"], "tags": ["NLP"],
                 "date": "2017", "doi": "", "url": "", "extra": "", "repository": "arXiv", "short_title": ""}
        same = {"title": "Attention Is All You Need", "authors": ["Ashish Vaswani", "Noam Shazeer"],
                "date": "2017-06-12", "repository": "arXiv", "url": "https://arxiv.org/abs/1706.03762"}
        other = {"title": "A Completely Different Paper About Proteins", "authors": ["Someone Else"]}
        with override_settings(METADATA_ONLINE_LOOKUP=True):
            with patch("apps.documents.services.pdf_metadata_service.fetch_arxiv_metadata", return_value=same):
                merged = de._enrich_online(dict(local), "1706.03762", None)
            self.assertEqual(merged["authors"], ["Ashish Vaswani", "Noam Shazeer"])
            self.assertEqual(merged["tags"], ["NLP"])
            with patch("apps.documents.services.crossref_service.fetch_metadata_from_doi", return_value=other):
                kept = de._enrich_online(dict(local), None, "10.1/x")
            self.assertEqual(kept["authors"], ["Ashish Vaswani"])
        # Tests run with lookups off: no network call at all.
        with patch("apps.documents.services.pdf_metadata_service.fetch_arxiv_metadata") as fetch:
            de._enrich_online(dict(local), "1706.03762", None)
            fetch.assert_not_called()


class HierarchicalChunksTests(_MediaTestCase):
    def test_hierarchical_chunks_grouped_by_parent(self):
        doc = self._doc_with_file()
        sections = [
            {"title": "1. Introduction", "page_start": 1, "page_end": 1,
             "text": "Short introduction about retrieval augmented generation."},
            {"title": "2. Method", "page_start": 2, "page_end": 3,
             "text": " ".join(f"word{i}" for i in range(400))},
        ]
        with patch("apps.documents.views.extract_sections_from_pdf", return_value=sections) as extract:
            resp = self.client.get(f"/api/v1/documents/{doc.id}/chunks/?strategy=hierarchical")
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        extract.assert_called_once_with(doc.file.path)
        data = resp.data
        self.assertEqual(data["strategy"], "hierarchical")
        self.assertEqual(data["total_parents"], 2)
        parents = data["parents"]
        self.assertEqual([p["section"] for p in parents], ["1. Introduction", "2. Method"])
        self.assertEqual(parents[0]["child_count"], 1)
        self.assertGreater(parents[1]["child_count"], 1)
        self.assertEqual(sum(p["child_count"] for p in parents), data["total_chunks"])
        self.assertEqual(len(data["chunks"]), data["total_chunks"])
        ids_by_parent = {p["parent_id"]: set(p["child_ids"]) for p in parents}
        for chunk in data["chunks"]:
            self.assertIn(chunk["chunk_id"], ids_by_parent[chunk["parent_id"]])
            self.assertNotIn("parent_text", chunk)  # sent once per parent instead
        self.assertTrue(all(p["parent_text"] for p in parents))

        # Sections are cached per file version: a second request does not re-extract.
        with patch("apps.documents.views.extract_sections_from_pdf", return_value=sections) as extract:
            resp = self.client.get(f"/api/v1/documents/{doc.id}/chunks/?strategy=section_overlap")
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        extract.assert_not_called()

    def test_existing_strategies_still_work_and_unknown_rejected(self):
        doc = Document.objects.create(owner=self.owner, title="T", extra="Some abstract text " * 30)
        for strategy in ("section", "section_token", "section_overlap"):
            resp = self.client.get(f"/api/v1/documents/{doc.id}/chunks/?strategy={strategy}")
            self.assertEqual(resp.status_code, status.HTTP_200_OK, strategy)
            self.assertEqual(resp.data["strategy"], strategy)
            self.assertGreater(resp.data["total_chunks"], 0)
        resp = self.client.get(f"/api/v1/documents/{doc.id}/chunks/?strategy=bogus")
        self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)


class IngestionQueueTests(TestCase):
    def setUp(self):
        # Fresh queue/registry so nothing leaks between tests; no worker thread is started.
        self._q = patch.object(webhook_service, "_job_queue", queue.Queue())
        self._a = patch.object(webhook_service, "_active_jobs", {})
        self._q.start()
        self._a.start()

    def tearDown(self):
        self._q.stop()
        self._a.stop()
        super().tearDown()

    def test_jobs_processed_sequentially_and_released(self):
        events = []
        running = {"n": 0, "max": 0}
        lock = threading.Lock()

        def fake_run(document_id, file_path, title="", owner_id=None):
            with lock:
                running["n"] += 1
                running["max"] = max(running["max"], running["n"])
            events.append(("start", document_id))
            events.append(("end", document_id))
            with lock:
                running["n"] -= 1
            return True

        with patch.object(webhook_service, "run_ingestion", side_effect=fake_run), \
             patch.object(webhook_service, "_ensure_worker") as ensure_worker:
            jobs = [webhook_service.enqueue_ingestion(i, f"/tmp/{i}.pdf", start_worker=False) for i in (1, 2, 3)]
            ensure_worker.assert_not_called()
            self.assertIs(webhook_service.get_ingest_thread(2), jobs[1])
            self.assertTrue(all(j.is_alive() for j in jobs))

            processed = webhook_service.drain_queue()

        self.assertEqual(processed, 3)
        self.assertEqual(events, [("start", 1), ("end", 1), ("start", 2), ("end", 2), ("start", 3), ("end", 3)])
        self.assertEqual(running["max"], 1)
        self.assertTrue(all(not j.is_alive() for j in jobs))
        self.assertIsNone(webhook_service.get_ingest_thread(1))
        self.assertEqual(webhook_service.get_active_jobs(), [])

    def test_failing_job_does_not_block_the_queue(self):
        calls = []

        def fake_run(document_id, *args, **kwargs):
            calls.append(document_id)
            if document_id == 1:
                raise RuntimeError("unexpected")
            return True

        with patch.object(webhook_service, "run_ingestion", side_effect=fake_run), \
             self.assertLogs("apps.documents.services.webhook_service", level="ERROR"):
            webhook_service.enqueue_ingestion(1, "a", start_worker=False)
            webhook_service.enqueue_ingestion(2, "b", start_worker=False)
            self.assertEqual(webhook_service.drain_queue(), 2)
        self.assertEqual(calls, [1, 2])
        self.assertEqual(webhook_service.get_active_jobs(), [])


class RunIngestionTests(TestCase):
    def setUp(self):
        self.owner = User.objects.create_user(username="ingest_owner", email="ingest_owner@univ.edu", password="pw123456")
        self.doc = Document.objects.create(owner=self.owner, title="Ingest Me")
        fd, self.path = tempfile.mkstemp(suffix=".pdf")
        os.write(fd, PDF_BYTES)
        os.close(fd)

    def tearDown(self):
        os.remove(self.path)
        super().tearDown()

    def _run(self, ingest_result=(5, object())):
        seen = []

        def fake_ingest(doc_id, file_path, strategy=None):
            seen.append(Document.objects.get(id=doc_id).rag_status)
            return ingest_result

        with patch("apps.documents.services.rag_service.ingest_document", side_effect=fake_ingest), \
             patch.object(webhook_service.requests, "post") as post:
            ok = webhook_service.run_ingestion(self.doc.id, self.path, "Ingest Me", self.owner.id)
        self.doc.refresh_from_db()
        return ok, seen, post

    @override_settings()
    def test_webhook_not_posted_when_url_unset(self):
        from django.conf import settings
        if hasattr(settings, "RAG_WEBHOOK_URL"):
            del settings.RAG_WEBHOOK_URL
        ok, seen, post = self._run()
        self.assertTrue(ok)
        self.assertEqual(seen, ["INDEXING"])
        self.assertEqual(self.doc.rag_status, "INDEXED")
        post.assert_not_called()

    @override_settings(RAG_WEBHOOK_URL="http://hooks.local/rag")
    def test_webhook_posted_when_url_set(self):
        ok, _, post = self._run()
        self.assertTrue(ok)
        post.assert_called_once()
        self.assertEqual(post.call_args.args[0], "http://hooks.local/rag")

    def test_zero_chunks_sets_failed(self):
        with self.assertLogs("apps.documents.services.webhook_service", level="ERROR"):
            ok, _, _ = self._run(ingest_result=(0, None))
        self.assertFalse(ok)
        self.assertEqual(self.doc.rag_status, "FAILED")


class IngestionWhileDocumentChangesTests(_MediaTestCase):
    """The document is deleted, or its PDF replaced or removed, before or during its indexing job."""

    def setUp(self):
        super().setUp()
        self.doc = self._doc_with_file(title="Changing paper")
        self.path = self.doc.file.path

    def _run(self, during=None, result=(5, object())):
        def fake_ingest(doc_id, file_path, strategy=None):
            if during:
                during()
            return result

        base = "apps.documents.services.rag_service."
        with patch(base + "ingest_document", side_effect=fake_ingest) as ingest, \
                patch(base + "delete_document_qdrant_data") as purge, \
                patch(base + "evict_rag_instance") as evict:
            ok = webhook_service.run_ingestion(self.doc.id, self.path)
        return ok, ingest, purge, evict

    def _replace(self):
        doc = Document.objects.get(id=self.doc.id)
        doc.file.save("replacement.pdf", SimpleUploadedFile("replacement.pdf", PDF_BYTES), save=False)
        Document.objects.filter(id=doc.id).update(file=doc.file.name, rag_status="PENDING")

    def _status(self):
        return Document.objects.get(id=self.doc.id).rag_status

    def test_unchanged_document_is_indexed(self):
        ok, _, purge, _ = self._run()
        self.assertTrue(ok)
        self.assertEqual(self._status(), "INDEXED")
        purge.assert_not_called()

    def test_deleted_before_the_job_starts(self):
        doc_id = self.doc.id
        Document.objects.filter(id=doc_id).delete()
        ok, ingest, _, _ = self._run()
        self.assertFalse(ok)
        ingest.assert_not_called()

    def test_deleted_while_indexing_leaves_no_index(self):
        doc_id = self.doc.id
        for result in ((5, object()), (0, None)):
            with self.subTest(result=result[0]):
                Document.objects.update_or_create(
                    id=doc_id, defaults={"owner": self.owner, "title": "x", "file": self.doc.file.name})
                ok, _, purge, evict = self._run(lambda: Document.objects.filter(id=doc_id).delete(), result)
                self.assertFalse(ok)
                purge.assert_called_once_with(doc_id)
                evict.assert_called_once_with(doc_id)

    def test_replaced_before_the_job_starts(self):
        self._replace()
        ok, ingest, purge, _ = self._run()
        self.assertFalse(ok)
        ingest.assert_not_called()
        purge.assert_not_called()
        self.assertEqual(self._status(), "PENDING")  # the replacement has its own job

    def test_replaced_while_indexing_keeps_the_new_status(self):
        for result in ((5, object()), (0, None)):  # the old job succeeds or fails
            with self.subTest(result=result[0]):
                self.doc.refresh_from_db()
                self.path = self.doc.file.path
                ok, _, purge, _ = self._run(self._replace, result)
                self.assertFalse(ok)
                purge.assert_not_called()
                self.assertEqual(self._status(), "PENDING")

    def test_removed_while_indexing_leaves_no_index(self):
        ok, _, purge, evict = self._run(lambda: Document.objects.filter(id=self.doc.id).update(file=""))
        self.assertFalse(ok)
        purge.assert_called_once_with(self.doc.id)
        evict.assert_called_once_with(self.doc.id)
        self.assertEqual(self._status(), "PENDING")  # the default for a document without a PDF


class StartupRecoveryTests(TestCase):
    def test_guard(self):
        runserver = ["manage.py", "runserver"]
        self.assertFalse(_should_run_startup_recovery(["manage.py", "test"], {}))
        self.assertFalse(_should_run_startup_recovery(["manage.py", "migrate"], {"RUN_MAIN": "true"}))
        self.assertFalse(_should_run_startup_recovery(["manage.py", "reindex_documents", "--all"], {}))
        self.assertFalse(_should_run_startup_recovery(runserver, {}))  # autoreloader parent
        self.assertTrue(_should_run_startup_recovery(runserver, {"RUN_MAIN": "true"}))
        self.assertTrue(_should_run_startup_recovery(runserver + ["--noreload"], {}))
        # Evaluation scripts / pytest call django.setup() and must never start ingestion.
        self.assertFalse(_should_run_startup_recovery(["eval/phases/phase_12_combination/scripts/run.py"], {}))
        self.assertFalse(_should_run_startup_recovery(["pytest"], {}))
        self.assertTrue(_should_run_startup_recovery(["/usr/bin/gunicorn", "core.wsgi"], {}))
        self.assertTrue(_should_run_startup_recovery(["serve.py"], {"RAG_STARTUP_RECOVERY": "1"}))
        self.assertFalse(_should_run_startup_recovery(runserver + ["--noreload"], {"RAG_STARTUP_RECOVERY": "0"}))

    def test_stuck_documents_reset_and_enqueued(self):
        owner = User.objects.create_user(username="recover_owner", email="recover_owner@univ.edu", password="pw123456")
        stuck = Document.objects.create(owner=owner, title="Stuck", rag_status="INDEXING", file="documents/stuck.pdf")
        stuck_no_file = Document.objects.create(owner=owner, title="Stuck no file", rag_status="INDEXING")
        done = Document.objects.create(owner=owner, title="Done", rag_status="INDEXED", file="documents/done.pdf")
        queued = Document.objects.create(owner=owner, title="Queued", rag_status="PENDING", file="documents/queued.pdf")
        queued_no_file = Document.objects.create(owner=owner, title="Metadata only", rag_status="PENDING")
        with patch("apps.documents.services.webhook_service.trigger_rag_ingestion") as trigger:
            self.assertEqual(recover_stuck_documents(), 2)
        self.assertEqual(
            sorted(c.kwargs["document_id"] for c in trigger.call_args_list), sorted([stuck.id, queued.id])
        )
        for doc, expected in ((stuck, "PENDING"), (stuck_no_file, "PENDING"), (done, "INDEXED"),
                              (queued, "PENDING"), (queued_no_file, "PENDING")):
            doc.refresh_from_db()
            self.assertEqual(doc.rag_status, expected)

    def test_recovery_never_raises(self):
        with patch("apps.documents.models.Document.objects") as objects:
            objects.filter.side_effect = RuntimeError("database not ready")
            self.assertEqual(recover_stuck_documents(), 0)


class ReindexCommandTests(TestCase):
    def test_single_indexing_pass(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        with override_settings(MEDIA_ROOT=tmp.name):
            owner = User.objects.create_user(username="cmd_owner", email="cmd_owner@univ.edu", password="pw123456")
            doc = Document.objects.create(owner=owner, title="Cmd Paper", rag_status="FAILED")
            doc.file.save("cmd.pdf", SimpleUploadedFile("cmd.pdf", PDF_BYTES), save=True)

            service = MagicMock()
            service.client.collection_exists.return_value = True
            service.client.count.return_value = SimpleNamespace(count=2)
            with patch("apps.documents.management.commands.reindex_documents.RagService") as rag_cls, \
                 patch("apps.documents.management.commands.reindex_documents.reindex_document",
                       return_value=SimpleNamespace(documents=[1, 2, 3, 4])) as reindex:
                rag_cls.get_instance.return_value = service
                call_command("reindex_documents", f"--doc-id={doc.id}", "--strategy=hierarchical", stdout=MagicMock())

            reindex.assert_called_once_with(doc.id, doc.file.path, strategy="hierarchical")
            service.index_chunks.assert_not_called()
            doc.refresh_from_db()
            self.assertEqual(doc.rag_status, "INDEXED")


class BulkDocumentActionTests(_MediaTestCase):
    """POST /api/v1/documents/bulk/ applies one action to many documents with per-document checks."""

    URL = "/api/v1/documents/bulk/"

    def setUp(self):
        super().setUp()
        from ..collections_app.models import Collection, CollectionShare
        self.Collection = Collection
        self.CollectionShare = CollectionShare
        self.other = User.objects.create_user(username="bulk_other", email="x@univ.edu", password="pw123456")
        self.parent = Collection.objects.create(owner=self.owner, name="Parent")
        self.child = Collection.objects.create(owner=self.owner, name="Child", parent=self.parent)
        self.mine = [Document.objects.create(owner=self.owner, title=f"Mine {i}") for i in range(3)]
        self.foreign = Document.objects.create(owner=self.other, title="Not shared")
        self.shared_edit = Document.objects.create(owner=self.other, title="Shared EDIT")
        DocumentShare.objects.create(document=self.shared_edit, shared_with_user=self.owner, permission="EDIT")
        self.shared_view = Document.objects.create(owner=self.other, title="Shared VIEW")
        DocumentShare.objects.create(document=self.shared_view, shared_with_user=self.owner, permission="VIEW")

    def _bulk(self, payload):
        return self.client.post(self.URL, payload, format="json")

    def _failed_reasons(self, resp):
        return {f["id"]: f["reason"] for f in resp.data["failed"]}

    def test_move_into_nested_collection_with_partial_failures(self):
        ids = [d.id for d in self.mine] + [self.foreign.id, self.shared_edit.id, self.shared_view.id]
        resp = self._bulk({"action": "move", "ids": ids, "collection_id": self.child.id})
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        # Changing a document's collection is owner-only (it could expose the document
        # through the target collection's shares), so the EDIT share is refused too.
        self.assertEqual(sorted(resp.data["succeeded"]), sorted(d.id for d in self.mine))
        self.assertEqual(
            self._failed_reasons(resp),
            {
                self.foreign.id: "not_found",
                self.shared_edit.id: "permission_denied",
                self.shared_view.id: "permission_denied",
            },
        )
        for d in self.mine:
            d.refresh_from_db()
            self.assertEqual(d.primary_collection_id, self.child.id)
        self.shared_view.refresh_from_db()
        self.assertIsNone(self.shared_view.primary_collection_id)

    def test_move_into_someone_elses_collection_is_forbidden(self):
        theirs = self.Collection.objects.create(owner=self.other, name="Theirs")
        resp = self._bulk({"action": "move", "ids": [self.mine[0].id], "collection_id": theirs.id})
        self.assertEqual(resp.status_code, status.HTTP_403_FORBIDDEN)
        self.mine[0].refresh_from_db()
        self.assertIsNone(self.mine[0].primary_collection_id)

        # An EDIT share on the collection allows filing into it.
        self.CollectionShare.objects.create(collection=theirs, shared_with_user=self.owner, permission="EDIT")
        resp = self._bulk({"action": "move", "ids": [self.mine[0].id], "collection_id": theirs.id})
        self.assertEqual(resp.data["succeeded"], [self.mine[0].id])

    def test_patch_cannot_file_into_someone_elses_collection(self):
        theirs = self.Collection.objects.create(owner=self.other, name="Theirs")
        url = f"/api/v1/documents/{self.mine[0].id}/"
        resp = self.client.patch(url, {"primary_collection": theirs.id}, format="json")
        self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)
        resp = self.client.patch(url, {"primary_collection": self.child.id}, format="json")
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.assertEqual(resp.data["primary_collection"], self.child.id)

    def test_remove_from_collection(self):
        Document.objects.filter(id__in=[d.id for d in self.mine]).update(primary_collection=self.child)
        resp = self._bulk({"action": "remove_from_collection", "ids": [d.id for d in self.mine]})
        self.assertEqual(len(resp.data["succeeded"]), 3)
        self.assertFalse(Document.objects.filter(primary_collection__isnull=False, owner=self.owner).exists())

    def test_trash_and_restore_are_owner_only(self):
        ids = [self.mine[0].id, self.mine[1].id, self.shared_edit.id]
        resp = self._bulk({"action": "trash", "ids": ids})
        self.assertEqual(sorted(resp.data["succeeded"]), sorted(ids[:2]))
        self.assertEqual(self._failed_reasons(resp), {self.shared_edit.id: "permission_denied"})
        self.assertEqual(Document.objects.filter(in_trash=True).count(), 2)

        resp = self._bulk({"action": "restore", "ids": ids[:2]})
        self.assertEqual(sorted(resp.data["succeeded"]), sorted(ids[:2]))
        self.assertFalse(Document.objects.filter(in_trash=True).exists())

    def test_add_tag(self):
        resp = self._bulk({"action": "add_tag", "ids": [self.mine[0].id, self.shared_view.id], "tag": " review "})
        self.assertEqual(resp.data["succeeded"], [self.mine[0].id])
        self.assertEqual(list(self.mine[0].tags.values_list("name", flat=True)), ["review"])
        self.assertEqual(self._bulk({"action": "add_tag", "ids": [self.mine[0].id], "tag": "  "}).status_code, 400)

    def test_remove_tag_only_touches_permitted_documents(self):
        """Removing a tag detaches it per document (EDIT needed); the shared Tag row stays for others."""
        tag = Tag.objects.create(name="draft")
        for d in (self.mine[0], self.mine[1], self.shared_view, self.foreign):
            d.tags.add(tag)
        resp = self._bulk({"action": "remove_tag", "ids": [self.mine[0].id, self.mine[1].id, self.shared_view.id], "tag": "draft"})
        self.assertEqual(sorted(resp.data["succeeded"]), sorted([self.mine[0].id, self.mine[1].id]))
        self.assertEqual(self._failed_reasons(resp), {self.shared_view.id: "permission_denied"})
        self.assertFalse(self.mine[0].tags.exists())
        self.assertTrue(self.shared_view.tags.filter(name="draft").exists())
        self.assertTrue(self.foreign.tags.filter(name="draft").exists())
        self.assertTrue(Tag.objects.filter(name="draft").exists())
        # an unknown tag is a no-op, not an error
        resp = self._bulk({"action": "remove_tag", "ids": [self.mine[2].id], "tag": "never-used"})
        self.assertEqual(resp.data["succeeded"], [self.mine[2].id])

    def test_delete_uses_full_cleanup(self):
        doc = self._doc_with_file(title="With file")
        path = doc.file.path
        self.assertTrue(os.path.exists(path))
        ids = [doc.id, self.mine[0].id, self.shared_edit.id]
        with patch("apps.documents.views.delete_document_qdrant_data") as qdrant_delete, \
             patch("apps.documents.views.evict_rag_instance") as evict:
            resp = self._bulk({"action": "delete", "ids": ids})
        self.assertEqual(sorted(resp.data["succeeded"]), sorted([doc.id, self.mine[0].id]))
        self.assertEqual(self._failed_reasons(resp), {self.shared_edit.id: "permission_denied"})
        self.assertEqual(sorted(c.args[0] for c in qdrant_delete.call_args_list), sorted([doc.id, self.mine[0].id]))
        self.assertEqual(evict.call_count, 2)
        self.assertFalse(os.path.exists(path))
        self.assertFalse(Document.objects.filter(id__in=[doc.id, self.mine[0].id]).exists())
        self.assertTrue(Document.objects.filter(id=self.shared_edit.id).exists())

    def test_invalid_requests(self):
        for payload in (
            {"action": "explode", "ids": [self.mine[0].id]},
            {"action": "trash", "ids": []},
            {"action": "trash", "ids": "1,2"},
            {"action": "trash", "ids": ["abc"]},
            {"action": "move", "ids": [self.mine[0].id]},
            {"action": "move", "ids": [self.mine[0].id], "collection_id": 999999},
        ):
            self.assertEqual(self._bulk(payload).status_code, status.HTTP_400_BAD_REQUEST, payload)

    def test_tree_counts_are_direct_and_exclude_trash(self):
        # Two shares on the collection used to multiply the count through the join.
        self.CollectionShare.objects.create(collection=self.child, shared_with_user=self.other, permission="VIEW")
        third = User.objects.create_user(username="bulk_third", email="t@univ.edu", password="pw123456")
        self.CollectionShare.objects.create(collection=self.child, shared_with_user=third, permission="VIEW")
        Document.objects.filter(id__in=[self.mine[0].id, self.mine[1].id]).update(primary_collection=self.child)
        Document.objects.filter(id=self.mine[2].id).update(primary_collection=self.child, in_trash=True)
        resp = self.client.get("/api/v1/collections/tree/")
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        parent = next(n for n in resp.data if n["id"] == self.parent.id)
        self.assertEqual(parent["document_count"], 0)
        self.assertEqual(parent["children"][0]["id"], self.child.id)
        self.assertEqual(parent["children"][0]["document_count"], 2)


# ---------------------------------------------------------------------------
# Regression tests for the backend bug-fix / security / performance pass (2026-11)
# ---------------------------------------------------------------------------

class _SharedFixture(_MediaTestCase):
    """Owner + viewer/commenter/editor shares on one document, plus an outsider."""

    def setUp(self):
        super().setUp()
        from ..collections_app.models import Collection, CollectionShare
        self.Collection = Collection
        self.CollectionShare = CollectionShare
        self.viewer = User.objects.create_user(username="fx_viewer", email="fx_viewer@univ.edu", password="pw123456")
        self.commenter = User.objects.create_user(username="fx_commenter", email="fx_commenter@univ.edu", password="pw123456")
        self.editor = User.objects.create_user(username="fx_editor", email="fx_editor@univ.edu", password="pw123456")
        self.outsider = User.objects.create_user(username="fx_outsider", email="fx_outsider@univ.edu", password="pw123456")
        self.doc = self._doc_with_file(title="Shared paper")
        for user, perm in ((self.viewer, "VIEW"), (self.commenter, "COMMENT"), (self.editor, "EDIT")):
            DocumentShare.objects.create(document=self.doc, shared_with_user=user, permission=perm)

    def _as(self, user):
        self.client.force_authenticate(user=user)
        return self.client


class CollectionPermissionTests(_SharedFixture):
    def setUp(self):
        super().setUp()
        self.col = self.Collection.objects.create(owner=self.owner, name="Owned")
        for user, perm in ((self.viewer, "VIEW"), (self.editor, "EDIT")):
            self.CollectionShare.objects.create(collection=self.col, shared_with_user=user, permission=perm)
        self.url = f"/api/v1/collections/{self.col.id}/"

    def test_shared_users_cannot_rename_move_or_delete(self):
        other = self.Collection.objects.create(owner=self.editor, name="Editor collection")
        for user in (self.viewer, self.editor):
            c = self._as(user)
            self.assertEqual(c.get(self.url).status_code, status.HTTP_200_OK)
            self.assertEqual(c.patch(self.url, {"name": "Hacked"}, format="json").status_code, status.HTTP_403_FORBIDDEN)
            self.assertEqual(c.put(self.url, {"name": "Hacked"}, format="json").status_code, status.HTTP_403_FORBIDDEN)
            self.assertEqual(c.delete(self.url).status_code, status.HTTP_403_FORBIDDEN)
            self.assertEqual(c.get(f"{self.url}shares/").status_code, status.HTTP_403_FORBIDDEN)
        resp = self._as(self.editor).patch(self.url, {"parent": other.id}, format="json")
        self.assertEqual(resp.status_code, status.HTTP_403_FORBIDDEN)
        self.col.refresh_from_db()
        self.assertEqual(self.col.name, "Owned")
        self.assertIsNone(self.col.parent_id)

        c = self._as(self.owner)
        self.assertEqual(c.patch(self.url, {"name": "Renamed"}, format="json").status_code, status.HTTP_200_OK)
        self.assertEqual(c.delete(self.url).status_code, status.HTTP_204_NO_CONTENT)

    def test_parent_must_be_usable_and_not_a_cycle(self):
        child = self.Collection.objects.create(owner=self.owner, name="Child", parent=self.col)
        grandchild = self.Collection.objects.create(owner=self.owner, name="Grandchild", parent=child)
        foreign = self.Collection.objects.create(owner=self.outsider, name="Private")
        c = self._as(self.owner)
        for parent in (self.col, child, grandchild):
            resp = c.patch(self.url, {"parent": parent.id}, format="json")
            self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST, parent.name)
        self.assertEqual(c.post("/api/v1/collections/", {"name": "Sneaky", "parent": foreign.id}, format="json").status_code,
                         status.HTTP_400_BAD_REQUEST)
        # An EDIT share on the parent allows a subcollection under it; a VIEW share does not.
        self.assertEqual(self._as(self.editor).post("/api/v1/collections/", {"name": "Sub", "parent": self.col.id},
                                                    format="json").status_code, status.HTTP_201_CREATED)
        self.assertEqual(self._as(self.viewer).post("/api/v1/collections/", {"name": "Sub", "parent": self.col.id},
                                                    format="json").status_code, status.HTTP_400_BAD_REQUEST)
        # Moving a collection under an unrelated collection of one's own still works.
        sibling = self.Collection.objects.create(owner=self.owner, name="Sibling")
        self.assertEqual(self._as(self.owner).patch(f"/api/v1/collections/{child.id}/", {"parent": sibling.id},
                                                    format="json").status_code, status.HTTP_200_OK)


class ShareCreationTests(_SharedFixture):
    def test_document_share_validation_and_upsert(self):
        url = f"/api/v1/documents/{self.doc.id}/shares/"
        c = self._as(self.owner)
        self.assertEqual(c.post(url, {"permission": "VIEW"}, format="json").status_code, status.HTTP_400_BAD_REQUEST)
        self.assertEqual(c.post(url, {"shared_with_email": self.owner.email}, format="json").status_code,
                         status.HTTP_400_BAD_REQUEST)
        self.assertEqual(c.post(url, {"shared_with_email": "nobody@univ.edu"}, format="json").status_code,
                         status.HTTP_400_BAD_REQUEST)
        self.assertEqual(c.post(url, {"shared_with_email": self.outsider.email, "permission": "ADMIN"},
                                format="json").status_code, status.HTTP_400_BAD_REQUEST)
        resp = c.post(url, {"shared_with_email": self.outsider.email.upper(), "permission": "VIEW"}, format="json")
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)
        # Sharing again changes the level instead of crashing on the unique constraint.
        resp = c.post(url, {"shared_with_email": self.outsider.email, "permission": "EDIT"}, format="json")
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.assertEqual(DocumentShare.objects.get(document=self.doc, shared_with_user=self.outsider).permission, "EDIT")
        self.assertEqual(c.delete(f"{url}abc/").status_code, status.HTTP_404_NOT_FOUND)

    def test_collection_share_validation_and_upsert(self):
        col = self.Collection.objects.create(owner=self.owner, name="C")
        url = f"/api/v1/collections/{col.id}/shares/"
        c = self._as(self.owner)
        self.assertEqual(c.post(url, {}, format="json").status_code, status.HTTP_400_BAD_REQUEST)
        self.assertEqual(c.post(url, {"shared_with_email": self.owner.email}, format="json").status_code,
                         status.HTTP_400_BAD_REQUEST)
        self.assertEqual(c.post(url, {"shared_with_email": self.viewer.email}, format="json").status_code,
                         status.HTTP_201_CREATED)
        self.assertEqual(c.post(url, {"shared_with_email": self.viewer.email, "permission": "COMMENT"},
                                format="json").status_code, status.HTTP_200_OK)
        self.assertEqual(self.CollectionShare.objects.get(collection=col).permission, "COMMENT")
        self.assertEqual(c.delete(f"{url}abc/").status_code, status.HTTP_404_NOT_FOUND)


class DocumentUpdateRuleTests(_SharedFixture):
    def test_trashed_document_can_be_restored_and_deleted(self):
        Document.objects.filter(id=self.doc.id).update(in_trash=True)
        resp = self.client.post(f"/api/v1/documents/{self.doc.id}/toggle-trash/")
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.assertFalse(resp.data["in_trash"])
        Document.objects.filter(id=self.doc.id).update(in_trash=True)
        self.assertEqual(self.client.get("/api/v1/documents/").data, [])  # the list still hides Trash
        with patch("apps.documents.views.delete_document_qdrant_data"), patch("apps.documents.views.evict_rag_instance"):
            self.assertEqual(self.client.delete(f"/api/v1/documents/{self.doc.id}/").status_code,
                             status.HTTP_204_NO_CONTENT)
        self.assertFalse(Document.objects.filter(id=self.doc.id).exists())

    def test_edit_share_cannot_change_owner_only_fields(self):
        mine = self.Collection.objects.create(owner=self.editor, name="Editor own")
        url = f"/api/v1/documents/{self.doc.id}/"
        c = self._as(self.editor)
        for payload in ({"in_trash": True}, {"is_duplicate": True}, {"is_publication": True},
                        {"primary_collection": mine.id}):
            self.assertEqual(c.patch(url, payload, format="json").status_code, status.HTTP_403_FORBIDDEN, payload)
        resp = c.patch(url, {"file": SimpleUploadedFile("x.pdf", PDF_BYTES, content_type="application/pdf")},
                       format="multipart")
        self.assertEqual(resp.status_code, status.HTTP_403_FORBIDDEN)
        # Unchanged values (a client re-sending the whole form) and plain metadata are fine.
        resp = c.patch(url, {"title": "Edited", "in_trash": False, "primary_collection": None}, format="json")
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.doc.refresh_from_db()
        self.assertEqual(self.doc.title, "Edited")
        self.assertFalse(self.doc.in_trash)
        self.trigger.assert_not_called()
        # The owner may change them.
        self.assertEqual(self._as(self.owner).patch(url, {"is_duplicate": True}, format="json").status_code,
                         status.HTTP_200_OK)

    def test_my_publications_lists_only_the_users_own_papers(self):
        self.doc.is_publication = True
        self.doc.save(update_fields=["is_publication"])
        own = Document.objects.create(owner=self.editor, title="Editor's paper", is_publication=True)
        resp = self._as(self.editor).get("/api/v1/documents/?section=publications")
        self.assertEqual([d["id"] for d in resp.data], [own.id])
        resp = self._as(self.owner).get("/api/v1/documents/?section=publications")
        self.assertEqual([d["id"] for d in resp.data], [self.doc.id])

    def test_replacing_pdf_removes_old_file(self):
        old_path = self.doc.file.path
        with patch("apps.documents.views.evict_rag_instance"):
            resp = self.client.patch(
                f"/api/v1/documents/{self.doc.id}/",
                {"file": SimpleUploadedFile("v2.pdf", PDF_BYTES + b" v2", content_type="application/pdf")},
                format="multipart",
            )
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.doc.refresh_from_db()
        self.assertTrue(os.path.exists(self.doc.file.path))
        self.assertFalse(os.path.exists(old_path))

    def test_non_numeric_query_params_are_400(self):
        self.assertEqual(self.client.get("/api/v1/documents/?collection_id=abc").status_code, status.HTTP_400_BAD_REQUEST)
        self.assertEqual(self.client.get(f"/api/v1/documents/{self.doc.id}/annotations/?page=x").status_code,
                         status.HTTP_400_BAD_REQUEST)
        self.assertEqual(self.client.get("/api/v1/notes/?document_id=x").status_code, status.HTTP_400_BAD_REQUEST)

    def test_duplicate_long_fields_missing_file_and_author_order(self):
        from .models import Author, DocumentAuthor
        doc = Document.objects.create(owner=self.owner, title="T" * 500, short_title="S" * 255, citation_key="k" * 100)
        doc.file.name = "documents/missing.pdf"
        doc.save()
        for order, last in ((1, "Zed"), (2, "Alpha")):
            DocumentAuthor.objects.create(document=doc, author=Author.objects.create(last_name=last), author_order=order)
        resp = self.client.post(f"/api/v1/documents/{doc.id}/duplicate/")
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)
        clone = Document.objects.get(id=resp.data["id"])
        self.assertEqual(len(clone.title), 500)
        self.assertEqual(len(clone.citation_key), 100)
        self.assertFalse(clone.file)
        self.assertEqual(
            list(clone.documentauthor_set.order_by("author_order").values_list("author__last_name", flat=True)),
            ["Zed", "Alpha"],
        )
        self.trigger.assert_not_called()


class RelatedAndChunksTests(_SharedFixture):
    def test_related_hides_inaccessible_and_validates_input(self):
        private = Document.objects.create(owner=self.owner, title="Owner private paper")
        url = f"/api/v1/documents/{self.doc.id}/related/"
        c = self._as(self.owner)
        self.assertEqual(c.post(url, {"related_document_id": private.id}, format="json").status_code, status.HTTP_201_CREATED)
        self.assertEqual([d["id"] for d in c.get(url).data], [private.id])
        # The viewer can open the shared document but not the owner's private one.
        self.assertEqual(self._as(self.viewer).get(url).data, [])

        c = self._as(self.owner)
        self.assertEqual(c.post(url, {"related_document_id": self.doc.id}, format="json").status_code,
                         status.HTTP_400_BAD_REQUEST)
        self.assertEqual(c.post(url, {"related_document_id": "abc"}, format="json").status_code,
                         status.HTTP_400_BAD_REQUEST)
        other = Document.objects.create(owner=self.owner, title="Other")
        self.assertEqual(c.post(url, {"related_document_id": other.id, "relation_type": "x" * 51},
                                format="json").status_code, status.HTTP_400_BAD_REQUEST)

    def test_related_list_shows_a_paper_once_when_both_directions_exist(self):
        other = Document.objects.create(owner=self.owner, title="Other")
        RelatedDocument.objects.create(document_1=self.doc, document_2=other)
        RelatedDocument.objects.create(document_1=other, document_2=self.doc)
        c = self._as(self.owner)
        for source, target in ((self.doc, other), (other, self.doc)):
            data = c.get(f"/api/v1/documents/{source.id}/related/").data
            self.assertEqual([d["id"] for d in data], [target.id])

    def test_related_reverse_link_is_not_stored_twice(self):
        other = Document.objects.create(owner=self.owner, title="Other")
        c = self._as(self.owner)
        first = c.post(f"/api/v1/documents/{self.doc.id}/related/", {"related_document_id": other.id}, format="json")
        reverse = c.post(f"/api/v1/documents/{other.id}/related/", {"related_document_id": self.doc.id}, format="json")
        self.assertEqual((first.status_code, reverse.status_code),
                         (status.HTTP_201_CREATED, status.HTTP_201_CREATED))
        self.assertEqual(reverse.data["id"], first.data["id"])
        self.assertEqual(RelatedDocument.objects.count(), 1)

    def test_chunk_parameters_validated(self):
        doc = Document.objects.create(owner=self.owner, title="T", extra="Some abstract text " * 30)
        base = f"/api/v1/documents/{doc.id}/chunks/?strategy=section_overlap"
        for params in ("&max_tokens=0", "&max_tokens=100000", "&max_tokens=50&overlap=50", "&overlap=-1"):
            resp = self.client.get(base + params)
            self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST, params)
        self.assertEqual(self.client.get(base + "&max_tokens=20&overlap=5").status_code, status.HTTP_200_OK)


class AnnotationRouterTests(_SharedFixture):
    PAYLOAD = {"page_number": 1, "type": "highlight", "color": "#ffeb3b", "rects": [], "selected_text": "x"}

    def test_create_via_router_requires_comment(self):
        url = "/api/v1/annotations/"
        payload = dict(self.PAYLOAD, document=self.doc.id)
        self.assertEqual(self._as(self.viewer).post(url, payload, format="json").status_code, status.HTTP_403_FORBIDDEN)
        self.assertEqual(self._as(self.outsider).post(url, payload, format="json").status_code, status.HTTP_404_NOT_FOUND)
        self.assertEqual(self._as(self.commenter).post(url, self.PAYLOAD, format="json").status_code,
                         status.HTTP_400_BAD_REQUEST)
        resp = self._as(self.commenter).post(url, payload, format="json")
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)
        anno = Annotation.objects.get(id=resp.data["id"])
        self.assertEqual((anno.document_id, anno.user_id), (self.doc.id, self.commenter.id))

    def test_edit_author_only_delete_author_or_owner(self):
        anno = Annotation.objects.create(document=self.doc, user=self.commenter, comment="mine")
        url = f"/api/v1/annotations/{anno.id}/"
        # The document owner sees it but cannot edit someone else's annotation.
        self.assertEqual(self._as(self.owner).patch(url, {"comment": "owner edit"}, format="json").status_code,
                         status.HTTP_403_FORBIDDEN)
        self.assertEqual(self._as(self.commenter).patch(url, {"comment": "edited"}, format="json").status_code,
                         status.HTTP_200_OK)
        # After the share is downgraded to VIEW, the author can no longer edit.
        DocumentShare.objects.filter(document=self.doc, shared_with_user=self.commenter).update(permission="VIEW")
        self.assertEqual(self._as(self.commenter).patch(url, {"comment": "again"}, format="json").status_code,
                         status.HTTP_403_FORBIDDEN)
        anno.refresh_from_db()
        self.assertEqual(anno.comment, "edited")
        # The document owner may delete (moderation).
        self.assertEqual(self._as(self.owner).delete(url).status_code, status.HTTP_204_NO_CONTENT)
        # Another collaborator cannot even see someone else's annotation through the router.
        other = Annotation.objects.create(document=self.doc, user=self.commenter)
        self.assertEqual(self._as(self.editor).delete(f"/api/v1/annotations/{other.id}/").status_code,
                         status.HTTP_404_NOT_FOUND)
        self.assertEqual(self._as(self.commenter).delete(f"/api/v1/annotations/{other.id}/").status_code,
                         status.HTTP_204_NO_CONTENT)


class PartialUpdateTests(_SharedFixture):
    def _dated(self):
        from datetime import datetime, timezone as tz
        Document.objects.filter(id=self.doc.id).update(date=datetime(2016, 5, 1, tzinfo=tz.utc))
        return f"/api/v1/documents/{self.doc.id}/"

    def test_update_without_a_date_keeps_it(self):
        url = self._dated()
        c = self._as(self.owner)
        collection = self.Collection.objects.create(owner=self.owner, name="Target")
        for body, fmt in (({"title": "Renamed"}, "json"), ({"primary_collection": collection.id}, "json"),
                          ({"tag_names": ["t"]}, "json"), ({"title": "Form"}, "multipart")):
            with self.subTest(body=body, format=fmt):
                self.assertEqual(c.patch(url, body, format=fmt).status_code, status.HTTP_200_OK)
                self.doc.refresh_from_db()
                self.assertIsNotNone(self.doc.date)
                self.assertEqual(self.doc.date.year, 2016)

    def test_date_can_still_be_cleared_or_shortened(self):
        c = self._as(self.owner)
        for value in (None, "", "  "):
            url = self._dated()
            self.assertEqual(c.patch(url, {"date": value}, format="json").status_code, status.HTTP_200_OK)
            self.doc.refresh_from_db()
            self.assertIsNone(self.doc.date, repr(value))
        for value, expected in (("2019", (2019, 1)), ("2020-07", (2020, 7))):
            self.assertEqual(c.patch(url, {"date": value}, format="json").status_code, status.HTTP_200_OK)
            self.doc.refresh_from_db()
            self.assertEqual((self.doc.date.year, self.doc.date.month), expected)
        created = c.post("/api/v1/documents/", {"title": "No date"}, format="json")
        self.assertEqual(created.status_code, status.HTTP_201_CREATED)
        self.assertIsNone(Document.objects.get(id=created.data["id"]).date)


class FullTextDownloadTests(SimpleTestCase):
    """PDF downloads only contact public addresses, including after redirects (all network calls are fake)."""

    PDF = b"%PDF-1.4\n" + b"x" * 2000
    HOSTS = {
        "papers.example": ["93.184.216.34"],
        "cdn.example": ["2606:2800:220:1:248:1893:25c8:1946"],
        "internal.example": ["10.0.0.5"],
        "mixed.example": ["93.184.216.34", "127.0.0.1"],
    }

    def _download(self, url, pages):
        """pages: url -> PDF bytes, or a redirect target. Returns (result, urls that were requested)."""
        import ipaddress
        import socket
        from .services import full_text_service as fts
        requested = []

        def getaddrinfo(host, port, *args, **kwargs):
            try:
                addresses = [str(ipaddress.ip_address(host))]
            except ValueError:
                if host not in self.HOSTS:
                    raise socket.gaierror("unknown host")
                addresses = self.HOSTS[host]
            return [(socket.AF_INET6 if ":" in a else socket.AF_INET, socket.SOCK_STREAM, 6, "", (a, port or 0))
                    for a in addresses]

        def get(target, **kwargs):
            from urllib.parse import urljoin
            requested.append(target)
            page = pages.get(target)
            redirect = isinstance(page, str)
            if redirect and kwargs.get("allow_redirects", True):
                return get(urljoin(target, page), **kwargs)  # what requests does by itself
            resp = MagicMock()
            resp.is_redirect = redirect
            resp.status_code = 302 if redirect else (200 if page else 404)
            resp.headers = {"location": page} if redirect else {}
            resp.iter_content.return_value = [page] if isinstance(page, bytes) else []
            return resp

        with patch.object(socket, "getaddrinfo", side_effect=getaddrinfo), \
                patch.object(fts.requests, "get", side_effect=get):
            return fts._download_valid_pdf(url), requested

    def test_private_addresses_are_never_contacted(self):
        for host in ("127.0.0.1:8000", "localhost", "10.0.0.5", "192.168.1.1", "172.16.0.1", "169.254.169.254",
                     "0.0.0.0", "100.64.0.1", "224.0.0.1", "[::1]", "[fe80::1]", "[fd00::1]", "[::ffff:127.0.0.1]",
                     "internal.example", "mixed.example", "unknown.example"):
            url = f"http://{host}/secret.pdf"
            with self.subTest(url=url):
                self.assertEqual(self._download(url, {url: self.PDF}), (None, []))
        for url in ("file:///etc/passwd.pdf", "ftp://papers.example/a.pdf", "http:///a.pdf", "http://[bad/a.pdf"):
            with self.subTest(url=url):
                self.assertEqual(self._download(url, {url: self.PDF}), (None, []))

    def test_redirect_to_a_private_address_is_not_followed(self):
        start = "https://papers.example/a.pdf"
        for target in ("http://127.0.0.1/x.pdf", "http://internal.example/x.pdf", "//169.254.169.254/x.pdf"):
            with self.subTest(target=target):
                pages = {start: target, target: self.PDF, "https:" + target: self.PDF}
                self.assertEqual(self._download(start, pages), (None, [start]))

    def test_public_redirects_still_work_and_end(self):
        start = "https://papers.example/a.pdf"
        content, requested = self._download(start, {
            start: "/moved", "https://papers.example/moved": "https://cdn.example/final",
            "https://cdn.example/final": self.PDF,
        })
        self.assertEqual(content, self.PDF)
        self.assertEqual(len(requested), 3)
        content, requested = self._download(start, {start: start})  # endless loop
        self.assertIsNone(content)
        self.assertLessEqual(len(requested), 10)


class DuplicateDocumentTests(_SharedFixture):
    def test_copy_keeps_the_abstract(self):
        Document.objects.filter(id=self.doc.id).update(extra="The abstract.")
        resp = self._as(self.owner).post(f"/api/v1/documents/{self.doc.id}/duplicate/")
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)
        self.assertEqual(Document.objects.get(id=resp.data["id"]).extra, "The abstract.")


class DocumentListTests(_SharedFixture):
    def test_list_has_the_fields_citations_need(self):
        fields = {"archive_id": "arXiv:1706.03762", "genre": "Preprint", "loc_in_archive": "Vol. 88, Issue 4"}
        Document.objects.filter(id=self.doc.id).update(**fields)
        row = next(d for d in self._as(self.owner).get("/api/v1/documents/").data if d["id"] == self.doc.id)
        self.assertEqual({k: row[k] for k in fields}, fields)


class AuthorOrderTests(_SharedFixture):
    """Citations depend on the author order, so it must be the saved one everywhere."""

    def setUp(self):
        super().setUp()
        self.c = self._as(self.owner)
        # The same author rows, created earlier in another order.
        self._create("Earlier", ["Zed Last", "Amy First", "Mid Dle"])

    def _create(self, title, names):
        resp = self.c.post("/api/v1/documents/", {"title": title, "author_names": names}, format="json")
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)
        return resp.data["id"]

    def _assert_order(self, doc_id, names):
        detail = self.c.get(f"/api/v1/documents/{doc_id}/").data
        self.assertEqual([a["full_name"] for a in detail["authors"]], names)
        row = next(d for d in self.c.get("/api/v1/documents/").data if d["id"] == doc_id)
        self.assertEqual(row["authors"], names)

    def test_order_of_a_new_document(self):
        names = ["Mid Dle", "Amy First", "Zed Last"]
        self._assert_order(self._create("Order", names), names)

    def test_order_after_reordering_and_duplicating(self):
        doc_id = self._create("Order", ["Mid Dle", "Amy First", "Zed Last"])
        names = ["New Person", "Zed Last", "Amy First"]
        resp = self.c.patch(f"/api/v1/documents/{doc_id}/", {"author_names": names}, format="json")
        self.assertEqual([a["full_name"] for a in resp.data["authors"]], names)
        self._assert_order(doc_id, names)
        copy_id = self.c.post(f"/api/v1/documents/{doc_id}/duplicate/").data["id"]
        self._assert_order(copy_id, names)

    def test_order_in_documents_shared_with_me(self):
        names = ["Mid Dle", "Amy First", "Zed Last"]
        doc_id = self._create("Order", names)
        reader = User.objects.create_user(
            username="order_reader", email="order_reader@example.com", password="Probe-pass-123")
        DocumentShare.objects.create(document_id=doc_id, shared_with_user=reader, permission="VIEW")
        rows = self._as(reader).get("/api/v1/shares/shared-with-me/").data
        self.assertEqual(next(d for d in rows if d["id"] == doc_id)["authors"], names)


class CollectionOrderTests(_SharedFixture):
    """Collections are sorted by name; PostgreSQL moves edited rows when a query has no order."""

    def test_editing_a_collection_does_not_move_it(self):
        c = self._as(self.owner)
        ids = {}
        for name in ("Beta", "alpha", "Gamma"):
            ids[name] = c.post("/api/v1/collections/", {"name": name}, format="json").data["id"]

        def order(url):
            rows = c.get(url).data
            rows = rows["results"] if isinstance(rows, dict) else rows
            return [r["id"] for r in rows if r["id"] in ids.values()]

        for url in ("/api/v1/collections/tree/", "/api/v1/collections/"):
            before = order(url)
            c.patch(f"/api/v1/collections/{before[0]}/", {"color": "#123456"}, format="json")
            self.assertEqual(order(url), before, url)
        self.assertEqual(order("/api/v1/collections/tree/"), [ids["alpha"], ids["Beta"], ids["Gamma"]])


class CollectionTreePermissionTests(_SharedFixture):
    """The tree tells each user what they may do with a collection."""

    def test_each_user_gets_their_own_permission(self):
        owner = self._as(self.owner)
        reader = User.objects.create_user(
            username="tree_reader", email="tree_reader@example.com", password="pw-12345-x")
        expected = {}
        for level in ("VIEW", "COMMENT", "EDIT"):
            cid = owner.post("/api/v1/collections/", {"name": f"Tree {level}"}, format="json").data["id"]
            resp = owner.post(f"/api/v1/collections/{cid}/shares/",
                              {"shared_with_email": reader.email, "permission": level}, format="json")
            self.assertEqual(resp.status_code, 201)
            expected[cid] = level
        own = self._as(reader).post("/api/v1/collections/", {"name": "Own"}, format="json").data["id"]

        def levels(user):
            return {n["id"]: n["user_permission"] for n in self._as(user).get("/api/v1/collections/tree/").data}

        self.assertEqual(levels(reader), {**expected, own: "OWNER"})
        owned = levels(self.owner)
        self.assertEqual({cid: owned[cid] for cid in expected}, dict.fromkeys(expected, "OWNER"))


class FindFullTextRaceTests(_SharedFixture):
    """The download can take a while; the paper may change before the PDF is saved."""

    def setUp(self):
        super().setUp()
        self.paper = Document.objects.create(owner=self.owner, title="No PDF yet", doi="10.1000/x")
        self.share = DocumentShare.objects.create(
            document=self.paper, shared_with_user=self.editor, permission="EDIT")

    def _find(self, user, during=lambda: None):
        def download(*args):
            during()
            return "found.pdf", PDF_BYTES

        client = self._as(user)
        client.raise_request_exception = False  # report a crash as a 500 response
        with patch("apps.documents.views.find_and_download_full_text", side_effect=download):
            return client.post(f"/api/v1/documents/{self.paper.id}/find-full-text/")

    def _stored(self):
        return sorted(f for _, _, files in os.walk(self._media.name) for f in files if f.startswith("found"))

    def test_saves_the_pdf(self):
        resp = self._find(self.editor)
        self.assertEqual(resp.status_code, 200)
        self.paper.refresh_from_db()
        self.assertEqual(len(self._stored()), 1)
        self.assertEqual(self.paper.rag_status, "PENDING")
        self.assertEqual(self.paper.file_size, len(PDF_BYTES))
        self.trigger.assert_called_once()

    def test_password_protected_download_is_not_attached(self):
        import pymupdf
        pdf = pymupdf.open()
        pdf.new_page()
        locked = pdf.tobytes(encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw="pw", owner_pw="own")
        pdf.close()
        with patch("apps.documents.views.find_and_download_full_text", return_value=("found.pdf", locked)):
            resp = self._as(self.owner).post(f"/api/v1/documents/{self.paper.id}/find-full-text/")
        self.assertEqual(resp.status_code, 404)
        self.assertIn("password protected", resp.data["detail"])
        self.assertEqual(self._stored(), [])
        self.trigger.assert_not_called()

    def test_paper_deleted_during_the_download(self):
        resp = self._find(self.owner, lambda: Document.objects.filter(id=self.paper.id).delete())
        self.assertEqual(resp.status_code, 404)
        self.assertEqual(self._stored(), [])
        self.trigger.assert_not_called()

    def test_pdf_attached_during_the_download_is_kept(self):
        def attach():
            doc = Document.objects.get(id=self.paper.id)
            doc.file.save("mine.pdf", SimpleUploadedFile("mine.pdf", PDF_BYTES), save=True)

        resp = self._find(self.owner, attach)
        self.assertEqual(resp.status_code, 200)
        self.paper.refresh_from_db()
        self.assertIn("mine", self.paper.file.name)
        self.assertEqual(self._stored(), [])
        self.trigger.assert_not_called()

    def test_edit_access_removed_during_the_download(self):
        def downgrade():
            DocumentShare.objects.filter(id=self.share.id).update(permission="VIEW")

        resp = self._find(self.editor, downgrade)
        self.assertEqual(resp.status_code, 403)
        self.paper.refresh_from_db()
        self.assertFalse(self.paper.file)
        self.assertEqual(self._stored(), [])


class EditDuringOtherChangesTests(_SharedFixture):
    """Editing some fields must not write old values of the others over newer changes."""

    def _edit(self, between):
        """PATCH the title; `between` runs after the request has read the paper."""
        from .views import DocumentViewSet
        original = DocumentViewSet.perform_update

        def perform_update(view, serializer):
            between()
            return original(view, serializer)

        client = self._as(self.owner)
        client.raise_request_exception = False
        with patch.object(DocumentViewSet, "perform_update", perform_update):
            return client.patch(f"/api/v1/documents/{self.doc.id}/", {"title": "New title"}, format="json")

    def test_other_fields_keep_their_newer_values(self):
        rows = Document.objects.filter(id=self.doc.id)
        rows.update(rag_status="INDEXING")
        resp = self._edit(lambda: rows.update(rag_status="INDEXED", in_trash=True, doi="10.1000/new"))
        self.assertEqual(resp.status_code, 200)
        self.doc.refresh_from_db()
        self.assertEqual(
            (self.doc.title, self.doc.rag_status, self.doc.in_trash, self.doc.doi),
            ("New title", "INDEXED", True, "10.1000/new"),
        )
        self.assertEqual(resp.data["rag_status"], "INDEXED")

    def test_a_pdf_attached_meanwhile_is_kept(self):
        Document.objects.filter(id=self.doc.id).update(file="")
        resp = self._edit(lambda: Document.objects.filter(id=self.doc.id).update(file="documents/new.pdf"))
        self.assertEqual(resp.status_code, 200)
        self.doc.refresh_from_db()
        self.assertEqual(self.doc.file.name, "documents/new.pdf")

    def test_a_deleted_paper_does_not_come_back(self):
        resp = self._edit(lambda: Document.objects.filter(id=self.doc.id).delete())
        self.assertEqual(resp.status_code, 404)
        self.assertFalse(Document.objects.filter(id=self.doc.id).exists())


class WantedStateTests(_SharedFixture):
    """Trash and read status can be set, not only switched, so an out-of-date tab cannot undo them."""

    def test_trash_and_restore(self):
        c = self._as(self.owner)
        url = f"/api/v1/documents/{self.doc.id}/toggle-trash/"
        for wanted in (True, True, False, False):
            resp = c.post(url, {"in_trash": wanted}, format="json")
            self.assertEqual((resp.status_code, resp.data["in_trash"]), (200, wanted))
        self.assertTrue(c.post(url).data["in_trash"])  # no body: switch, as before
        self.assertEqual(c.post(url, {"in_trash": "yes"}, format="json").status_code, 400)

    def test_read_and_unread(self):
        c = self._as(self.owner)
        url = f"/api/v1/documents/{self.doc.id}/toggle-read/"
        first = c.post(url, {"read": True}, format="json").data["last_read"]
        self.assertIsNotNone(first)
        self.assertEqual(c.post(url, {"read": True}, format="json").data["last_read"], first)
        self.assertIsNone(c.post(url, {"read": False}, format="json").data["last_read"])
        self.assertIsNone(c.post(url, {"read": False}, format="json").data["last_read"])
        self.assertIsNotNone(c.post(url).data["last_read"])  # no body: switch, as before
        self.assertEqual(c.post(url, {"read": 1}, format="json").status_code, 400)


class EditAfterDeleteTests(_SharedFixture):
    """An edit that reaches the server after a delete (e.g. from another tab) must not bring the
    item back: Django's save() inserts a missing row again."""

    def _edit_while_deleted(self, viewset, model, obj, url, body):
        original = viewset.perform_update

        def perform_update(view, serializer):
            model.objects.filter(pk=obj.pk).delete()
            return original(view, serializer)

        client = self._as(self.owner)
        client.raise_request_exception = False
        with patch.object(viewset, "perform_update", perform_update):
            resp = client.patch(url, body, format="json")
        self.assertEqual(resp.status_code, 404)
        self.assertFalse(model.objects.filter(pk=obj.pk).exists())

    def test_annotation(self):
        from .views import AnnotationViewSet
        anno = Annotation.objects.create(document=self.doc, user=self.owner, page_number=1, type="note",
                                         rects=[], comment="old")
        self._edit_while_deleted(AnnotationViewSet, Annotation, anno, f"/api/v1/annotations/{anno.id}/",
                                 {"comment": "new"})

    def test_note(self):
        from .views import NoteViewSet
        note = Note.objects.create(user=self.owner, document=self.doc, title="Old")
        self._edit_while_deleted(NoteViewSet, Note, note, f"/api/v1/notes/{note.id}/", {"title": "New"})

    def test_collection(self):
        from ..collections_app.views import CollectionViewSet
        col = self.Collection.objects.create(owner=self.owner, name="Old")
        self._edit_while_deleted(CollectionViewSet, self.Collection, col, f"/api/v1/collections/{col.id}/",
                                 {"name": "New"})


class MalformedRequestTests(_SharedFixture):
    """Malformed input gets a 4xx answer, never a server error."""

    def setUp(self):
        super().setUp()
        self.c = self._as(self.owner)
        self.c.raise_request_exception = False  # report a crash as a 500 response

    def test_body_that_is_not_a_json_object(self):
        base = f"/api/v1/documents/{self.doc.id}"
        for url in ("/api/v1/documents/", f"{base}/chat/", f"{base}/reindex/", f"{base}/related/",
                    f"{base}/shares/", f"{base}/annotations/", "/api/v1/documents/bulk/",
                    "/api/v1/metadata/lookup-doi/", "/api/v1/notes/", "/api/v1/collections/",
                    "/api/v1/auth/logout/", "/api/v1/auth/register/", "/api/v1/auth/token/"):
            for body in ([], ["x"], "text", 5):
                with self.subTest(url=url, body=body):
                    resp = self.c.post(url, body, format="json")
                    self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)

    def test_bulk_action_must_be_text(self):
        for action in ([], [None], {}, {"a": 1}, 5, None):
            with self.subTest(action=action):
                resp = self.c.post("/api/v1/documents/bulk/", {"action": action, "ids": [self.doc.id]}, format="json")
                self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)

    def test_ids_outside_the_database_range(self):
        base = f"/api/v1/documents/{self.doc.id}"
        for big in ("9" * 30, "-" + "9" * 30, str(2 ** 63)):
            for url in (f"/api/v1/documents/?collection_id={big}", f"{base}/chunks/?collection_id={big}",
                        f"{base}/annotations/?page={big}", f"/api/v1/documents/rag-status/?ids={big}",
                        f"/api/v1/notes/?document_id={big}", f"/api/v1/documents/{big}/",
                        f"/api/v1/notes/{big}/", f"/api/v1/annotations/{big}/", f"/api/v1/collections/{big}/"):
                with self.subTest(url=url):
                    self.assertLess(self.c.get(url).status_code, 500)
            for url in (f"{base}/shares/{big}/",):
                with self.subTest(url=url):
                    self.assertLess(self.c.delete(url).status_code, 500)
            number = int(big)
            for url, body in ((f"{base}/related/", {"related_document_id": number}),
                              ("/api/v1/documents/bulk/", {"action": "trash", "ids": [number]}),
                              ("/api/v1/documents/bulk/", {"action": "move", "ids": [self.doc.id], "collection_id": number}),
                              ("/api/v1/notes/", {"title": "n", "document": number}),
                              ("/api/v1/annotations/", {"document": number, "page_number": 1}),
                              (f"{base}/annotations/", {"page_number": number, "type": "note", "rects": []}),
                              ("/api/v1/collections/", {"name": "c", "parent": number})):
                with self.subTest(url=url, body=body):
                    self.assertLess(self.c.post(url, body, format="json").status_code, 500)

    def test_null_characters_do_not_reach_postgres(self):
        nul = "a\x00b"
        for param in ("search", "tag", "section", "collection_id", "in_trash"):
            with self.subTest(param=param):
                self.assertLess(self.c.get("/api/v1/documents/", {param: nul}).status_code, 500)
        base = f"/api/v1/documents/{self.doc.id}"
        for field in ("title", "doi", "extra", "citation_key", "url", "language"):
            with self.subTest(patch=field):
                self.assertLess(self.c.patch(f"{base}/", {field: nul}, format="json").status_code, 500)
        for field in ("tag_names", "domain_names", "author_names"):
            with self.subTest(patch=field):
                self.assertLess(self.c.patch(f"{base}/", {field: [nul]}, format="json").status_code, 500)
        for url, body in (("/api/v1/documents/bulk/", {"action": "add_tag", "ids": [self.doc.id], "tag": nul}),
                          ("/api/v1/documents/bulk/", {"action": "remove_tag", "ids": [self.doc.id], "tag": nul}),
                          (f"{base}/shares/", {"shared_with_email": nul + "@example.com", "permission": "VIEW"}),
                          (f"{base}/related/", {"related_document_id": self._other().id, "relation_type": nul}),
                          (f"{base}/annotations/", {"page_number": 1, "type": "note", "rects": [{"x1": nul}]}),
                          (f"{base}/annotations/", {"page_number": 1, "type": "note", "rects": [], "comment": nul}),
                          ("/api/v1/notes/", {"title": nul}),
                          ("/api/v1/collections/", {"name": nul}),
                          ("/api/v1/auth/token/", {"username": nul, "password": "x"})):
            with self.subTest(url=url, body=body):
                self.assertLess(self.c.post(url, body, format="json").status_code, 500)

    def _other(self):
        return Document.objects.create(owner=self.owner, title="Other")


class TagVisibilityTests(_SharedFixture):
    def test_tags_limited_to_accessible_documents(self):
        from .models import Tag
        self.doc.tags.add(Tag.objects.create(name="shared-tag"))
        secret = Document.objects.create(owner=self.outsider, title="Secret")
        secret.tags.add(Tag.objects.create(name="secret-project"))

        def names(user):
            data = self._as(user).get("/api/v1/tags/").data
            rows = data["results"] if isinstance(data, dict) else data
            return {t["name"] for t in rows}

        self.assertEqual(names(self.viewer), {"shared-tag"})
        self.assertIn("secret-project", names(self.outsider))
        self.assertNotIn("secret-project", names(self.owner))


class ProtectedFileTests(_SharedFixture):
    def test_file_endpoint_permissions(self):
        url = f"/api/v1/documents/{self.doc.id}/file/"
        resp = self._as(self.owner).get(url)
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.assertEqual(resp["Content-Type"], "application/pdf")
        self.assertTrue(resp["Content-Disposition"].startswith("inline"))
        # Consume the stream (the test client then closes it safely; an explicit close()
        # would fire request_finished and close the test DB connection).
        self.assertEqual(b"".join(resp.streaming_content), PDF_BYTES)
        resp = self._as(self.viewer).get(url)
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.assertEqual(b"".join(resp.streaming_content), PDF_BYTES)
        self.assertEqual(self._as(self.outsider).get(url).status_code, status.HTTP_404_NOT_FOUND)
        self.assertEqual(APIClient().get(url).status_code, status.HTTP_401_UNAUTHORIZED)

        no_file = Document.objects.create(owner=self.owner, title="Metadata only")
        self.assertEqual(self._as(self.owner).get(f"/api/v1/documents/{no_file.id}/file/").status_code,
                         status.HTTP_404_NOT_FOUND)

    def test_file_url_points_to_api_and_media_not_routed(self):
        from django.urls import Resolver404, resolve
        resp = self._as(self.owner).get(f"/api/v1/documents/{self.doc.id}/")
        self.assertTrue(resp.data["file_url"].endswith(f"/api/v1/documents/{self.doc.id}/file/"))
        listed = self.client.get("/api/v1/documents/").data
        self.assertTrue(listed[0]["file_url"].endswith(f"/api/v1/documents/{self.doc.id}/file/"))
        with self.assertRaises(Resolver404):
            resolve(f"/media/{self.doc.file.name}")
        self.assertEqual(self.client.get(f"/media/{self.doc.file.name}").status_code, status.HTTP_404_NOT_FOUND)


class RagStatusAndReadinessTests(_SharedFixture):
    def test_batched_rag_status(self):
        secret = Document.objects.create(owner=self.outsider, title="Secret", rag_status="FAILED")
        url = "/api/v1/documents/rag-status/"
        resp = self._as(self.viewer).get(f"{url}?ids={self.doc.id},{secret.id},999999")
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.assertEqual(resp.data, [{"id": self.doc.id, "rag_status": "INDEXED"}])
        for query in ("", "?ids=", "?ids=1,x", "?ids=" + ",".join(str(i) for i in range(101))):
            self.assertEqual(self.client.get(url + query).status_code, status.HTTP_400_BAD_REQUEST, query)

    def test_chat_and_summary_409_while_pending_with_file(self):
        Document.objects.filter(id=self.doc.id).update(rag_status="PENDING")
        with patch("apps.documents.views.query_document") as q, patch("apps.documents.views.summarize_document") as s:
            r1 = self.client.post(f"/api/v1/documents/{self.doc.id}/chat/", {"question": "Q?"}, format="json")
            r2 = self.client.post(f"/api/v1/documents/{self.doc.id}/summarize/", {}, format="json")
        for resp in (r1, r2):
            self.assertEqual(resp.status_code, status.HTTP_409_CONFLICT)
            self.assertEqual(resp.data["code"], "indexing")
        q.assert_not_called()
        s.assert_not_called()

    def test_default_reindex_is_queued(self):
        url = f"/api/v1/documents/{self.doc.id}/reindex/"
        with patch("apps.documents.views.reindex_document") as reindex, \
             patch("apps.documents.views.evict_rag_instance") as evict:
            resp = self.client.post(url, {}, format="json")
        self.assertEqual(resp.status_code, status.HTTP_202_ACCEPTED)
        self.assertEqual(resp.data["status"], "PENDING")
        reindex.assert_not_called()
        evict.assert_called_once_with(self.doc.id)
        self.trigger.assert_called_once()
        self.doc.refresh_from_db()
        self.assertEqual(self.doc.rag_status, "PENDING")

        Document.objects.filter(id=self.doc.id).update(rag_status="INDEXING")
        self.assertEqual(self.client.post(url, {}, format="json").status_code, status.HTTP_409_CONFLICT)

    def test_chat_is_throttled(self):
        from django.core.cache import cache
        from rest_framework.throttling import ScopedRateThrottle
        cache.clear()
        self.addCleanup(cache.clear)
        with patch.object(ScopedRateThrottle, "THROTTLE_RATES", {"chat": "2/min"}), \
             patch("apps.documents.views.query_document", return_value={"answer": "ok"}):
            codes = [
                self.client.post(f"/api/v1/documents/{self.doc.id}/chat/", {"question": "Q?"}, format="json").status_code
                for _ in range(3)
            ]
        self.assertEqual(codes, [200, 200, 429])


class MetadataEndpointTests(_MediaTestCase):
    def test_metadata_endpoints_require_authentication(self):
        anon = APIClient()
        self.assertEqual(anon.post("/api/v1/metadata/lookup-doi/", {"doi": "10.1/x"}, format="json").status_code,
                         status.HTTP_401_UNAUTHORIZED)
        upload = SimpleUploadedFile("p.pdf", PDF_BYTES, content_type="application/pdf")
        self.assertEqual(anon.post("/api/v1/metadata/extract-pdf/", {"file": upload}, format="multipart").status_code,
                         status.HTTP_401_UNAUTHORIZED)

    def test_doi_must_be_a_short_string(self):
        with patch("apps.documents.views.fetch_metadata_from_doi") as fetch:
            for doi in (42, ["10.1/x"], "x" * 300):
                resp = self.client.post("/api/v1/metadata/lookup-doi/", {"doi": doi}, format="json")
                self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST, doi)
            fetch.assert_not_called()

    def test_extract_rejects_damaged_pdf_with_valid_header(self):
        upload = SimpleUploadedFile("broken.pdf", b"%PDF-1.7\n" + b"\x00garbage" * 200, content_type="application/pdf")
        resp = self.client.post("/api/v1/metadata/extract-pdf/", {"file": upload}, format="multipart")
        self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn("damaged", resp.data["detail"])

    def test_password_protected_pdf_is_refused_with_a_clear_message(self):
        import pymupdf

        def pdf_bytes(**encryption):
            pdf = pymupdf.open()
            pdf.new_page().insert_text((72, 72), "Hello")
            data = pdf.tobytes(**encryption)
            pdf.close()
            return data

        locked = pdf_bytes(encryption=pymupdf.PDF_ENCRYPT_AES_256, user_pw="pw", owner_pw="own")
        resp = self.client.post("/api/v1/metadata/extract-pdf/",
                                {"file": SimpleUploadedFile("locked.pdf", locked, content_type="application/pdf")},
                                format="multipart")
        self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn("password protected", resp.data["detail"])

        resp = self.client.post("/api/v1/documents/",
                                {"title": "Locked", "file": SimpleUploadedFile("locked.pdf", locked, content_type="application/pdf")},
                                format="multipart")
        self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)
        self.assertIn("password protected", str(resp.data["file"]))
        self.assertFalse(Document.objects.filter(title="Locked").exists())

        # Only an owner password (printing/copying limits): opens without a password, accepted.
        restricted = pdf_bytes(encryption=pymupdf.PDF_ENCRYPT_AES_256, owner_pw="own", user_pw="",
                               permissions=pymupdf.PDF_PERM_ACCESSIBILITY)
        with patch("apps.documents.views.extract_metadata_from_pdf", return_value={"title": "T", "authors": []}):
            resp = self.client.post("/api/v1/metadata/extract-pdf/",
                                    {"file": SimpleUploadedFile("r.pdf", restricted, content_type="application/pdf")},
                                    format="multipart")
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        resp = self.client.post("/api/v1/documents/",
                                {"title": "Restricted", "file": SimpleUploadedFile("r.pdf", restricted, content_type="application/pdf")},
                                format="multipart")
        self.assertEqual(resp.status_code, status.HTTP_201_CREATED)

    def test_extract_size_cap_and_first_pages_only(self):
        import pymupdf
        upload = SimpleUploadedFile("p.pdf", PDF_BYTES, content_type="application/pdf")
        with patch("apps.documents.views.MAX_UPLOAD_BYTES", 10):
            resp = self.client.post("/api/v1/metadata/extract-pdf/", {"file": upload}, format="multipart")
        self.assertEqual(resp.status_code, status.HTTP_400_BAD_REQUEST)

        pdf = pymupdf.open()
        for _ in range(12):
            pdf.new_page()
        data = pdf.tobytes()
        pdf.close()
        seen = {}

        def fake_extract(path):
            with pymupdf.open(path) as d:
                seen["pages"] = d.page_count
            return {"title": "T", "authors": []}

        with patch("apps.documents.views.extract_metadata_from_pdf", side_effect=fake_extract):
            resp = self.client.post("/api/v1/metadata/extract-pdf/",
                                    {"file": SimpleUploadedFile("long.pdf", data, content_type="application/pdf")},
                                    format="multipart")
        self.assertEqual(resp.status_code, status.HTTP_200_OK)
        self.assertEqual(seen["pages"], 5)


class DemoPathRegressionTests(SimpleTestCase):
    """Answer sources, reference filtering and LLM fallback timing used on the demo path."""

    @staticmethod
    def _chunk(section="Results", page=3, loc_page=5, score=0.5):
        from langchain_core.documents import Document as LCDocument
        return (LCDocument(page_content="Passage text.", metadata={
            "page": page, "loc_page_start": loc_page, "section": section, "dense_score": score,
            "matched_child_id": "c1", "matched_child_text": "Passage text.",
        }), score)

    def _query(self, question, chunks, answer="Answer [Page 5]."):
        from .services import rag_service as rs
        rag = MagicMock()
        rag.documents = [chunks[0][0]]
        rag.hybrid_search.return_value = chunks
        with patch.object(rs, "get_or_create_rag", return_value=rag), \
                patch.object(rs, "screen_question", return_value=None), \
                patch.object(rs, "_generate", return_value=(answer, "m (Remote GPU)")) as gen:
            return rs.query_document(1, "x.pdf", question, "T"), rag, gen

    def test_source_and_prompt_use_the_passage_page(self):
        res, _, gen = self._query("What is the result?", [self._chunk(score=0.9)])
        self.assertEqual(res["sources"][0]["page"], 5)
        self.assertIn("Snippet (Page 5,", gen.call_args.args[0])

    @staticmethod
    def _page_break_meta(lead_lines, body="The result is 42 percent.", **extra):
        """A passage whose first lines are on page 4 and whose last line is on page 5 (one rect per line)."""
        text = "\n".join([*lead_lines, body])
        return {
            "page": 2, "section": "Results", "parent_id": "p1", "chunk_id": "c1", "matched_child_id": "c1",
            "child_text": text, "matched_child_text": text, "dense_score": 0.9,
            "loc_page_start": 4, "loc_page_end": 5,
            "locations": [
                {"page": 4, "width": 612, "height": 792,
                 "rects": [[50, 700 + 10 * i, 90, 708 + 10 * i] for i in range(len(lead_lines))]},
                {"page": 5, "width": 612, "height": 792, "rects": [[50, 80, 300, 90]]},
            ],
            **extra,
        }

    def test_citation_skips_a_leading_page_number_or_known_footer(self):
        import copy
        from .services import rag_service as rs
        footer = "Downloaded on May 31,2021 at 12:11:57 UTC from IEEE Xplore.  Restrictions apply."
        for lead in (["4"], ["Restrictions apply."], [footer],
                     ["Authorized licensed use limited to: Some University. " + footer], ["4", footer]):
            meta = self._page_break_meta(lead)
            before = copy.deepcopy(meta)
            loc = rs.citation_location(meta)
            self.assertEqual((loc["page"], loc["page_start"], loc["page_end"]), (5, 5, 5), lead)
            self.assertEqual([x["page"] for x in loc["locations"]], [5], lead)
            self.assertEqual(rs.source_page(meta), 5, lead)
            self.assertEqual(meta, before)  # the stored metadata is not modified

    def test_citation_keeps_the_first_page_when_it_has_real_text(self):
        from .services import rag_service as rs
        for lead in (["During inference, we", "9"], ["Restrictions apply. We also note"], ["12345"], ["Table 4"]):
            meta = self._page_break_meta(lead)
            loc = rs.citation_location(meta)
            self.assertEqual((loc["page"], loc["locations"]), (4, meta["locations"]), lead)
        # Rectangles that do not match the text lines one to one, one page only, or no location: unchanged.
        uneven = self._page_break_meta(["4"])
        uneven["locations"][1]["rects"].append([50, 95, 300, 105])
        self.assertEqual(rs.citation_location(uneven)["page"], 4)
        single = self._page_break_meta(["4"])
        single.update(locations=single["locations"][:1], child_text="4", matched_child_text="4", loc_page_end=4)
        self.assertEqual(rs.citation_location(single)["page"], 4)
        self.assertEqual(rs.citation_location({"page": 7}),
                         {"page": 7, "page_start": None, "page_end": None, "locations": None})

    def test_answer_prompt_and_source_agree_on_the_page_after_a_footer(self):
        from langchain_core.documents import Document as LCDocument
        chunk = (LCDocument(page_content="The result is 42 percent.", metadata=self._page_break_meta(["4"])), 0.9)
        res, _, gen = self._query("What is the result?", [chunk], answer="It is 42 percent [Page 5].")
        source = res["sources"][0]
        self.assertIn("Snippet (Page 5,", gen.call_args.args[0])
        self.assertEqual((source["page"], source["page_start"], source["locations"][0]["page"]), (5, 5, 5))

    def test_aligned_and_summary_sources_skip_a_leading_footer(self):
        from langchain_core.documents import Document as LCDocument
        from .services import rag_service as rs
        text = "The result is 42 percent."
        child = LCDocument(page_content=text, metadata=self._page_break_meta(["4"], body=text))
        rag = MagicMock()
        rag.documents = [child]
        source = {"parent_id": "p1", "text": "Background.", "chunk_id": "c0", "page": 2}
        parent = LCDocument(page_content="4\n" + text, metadata={})
        aligned = rs.align_sources_to_answer(rag, [source], [(parent, 0.9)], "What is the result?", "It is 42 percent.")
        self.assertEqual((aligned[0]["chunk_id"], aligned[0]["page"], aligned[0]["locations"][0]["page"]), ("c1", 5, 5))
        with patch.object(rs, "get_or_create_rag", return_value=rag), \
                patch.object(rs, "_generate", return_value=("Summary", "m")):
            summary = rs.summarize_document(1, "x.pdf", "T")
        first = summary["sources"][0]
        self.assertEqual((first["page"], first["page_start"], first["locations"][0]["page"]), (5, 5, 5))

    def test_references_excluded_unless_asked(self):
        _, rag, _ = self._query("What is the result?", [self._chunk(score=0.9)])
        self.assertTrue(rag.hybrid_search.call_args.kwargs["exclude_references"])
        _, rag, _ = self._query("Which references discuss this?", [self._chunk(score=0.9)])
        self.assertFalse(rag.hybrid_search.call_args.kwargs["exclude_references"])

    @override_settings(RAG_MIN_SIMILARITY_SCORE=0.80)  # score 0.5 must fall below the gate
    def test_suggested_question_skips_similarity_gate_only(self):
        res, _, _ = self._query("Explain the core methodology & architecture.", [self._chunk(score=0.5)])
        self.assertTrue(res["sources"])
        res, _, _ = self._query("Explain something unrelated.", [self._chunk(score=0.5)])
        self.assertEqual(res["sources"], [])

    def test_reference_section_names(self):
        from .services.rag_service import is_reference_section
        for name in ("References", "REFERENCES", "7. References", "Bibliography"):
            self.assertTrue(is_reference_section(name), name)
        for name in ("Related Work", "A. Expanded Related Work", "", None):
            self.assertFalse(is_reference_section(name), name)

    @override_settings(OLLAMA_BASE_URL="http://remote", OLLAMA_MODEL="m", OLLAMA_API_KEY="k",
                       OLLAMA_FALLBACK_URL="http://localhost:11434", OLLAMA_FALLBACK_MODEL="f",
                       OLLAMA_TIMEOUT=60, OLLAMA_PRIMARY_TIMEOUT=40)
    def test_primary_timeout_leaves_time_for_fallback(self):
        from .services import rag_service as rs
        with patch.object(rs, "_generate_with_ollama", side_effect=[None, "ok"]) as call:
            text, label = rs._generate("p")
        self.assertEqual((text, label), ("ok", "f (Local RAG)"))
        self.assertEqual(call.call_args_list[0].kwargs["read_timeout"], 40)
        self.assertNotIn("read_timeout", call.call_args_list[1].kwargs)

    def test_embedding_model_has_no_silent_fallback(self):
        from .services import rag_service as rs
        with patch.object(rs, "_shared_embedding_model", None), \
                patch("sentence_transformers.SentenceTransformer", side_effect=OSError("missing")) as st:
            self.assertIsNone(rs.get_embedding_model())
        self.assertEqual(st.call_count, 1)

    def test_citation_moves_to_the_passage_supporting_the_answer(self):
        from langchain_core.documents import Document as LCDocument
        from .services import rag_service as rs
        first = LCDocument(page_content="General background on models.", metadata={
            "parent_id": "p1", "child_text": "General background on models.", "chunk_id": "c1", "loc_page_start": 2})
        second = LCDocument(page_content="The flip rate was 16.9 percent.", metadata={
            "parent_id": "p1", "child_text": "The flip rate was 16.9 percent.", "chunk_id": "c2", "loc_page_start": 3})
        unread = LCDocument(page_content="Another value is 16.9 here.", metadata={
            "parent_id": "p1", "child_text": "Another value is 16.9 here.", "chunk_id": "c3", "loc_page_start": 9})
        parent = LCDocument(page_content="General background on models. The flip rate was 16.9 percent.", metadata={})
        source = {"parent_id": "p1", "text": "General background on models.", "chunk_id": "c1", "page": 2}
        out = rs.align_sources_to_answer(
            SimpleNamespace(documents=[first, second, unread]), [source], [(parent, 0.9)], "What is the flip rate?", "It is 16.9.")
        self.assertEqual((out[0]["chunk_id"], out[0]["page"]), ("c2", 3))

    def test_convex_mode_finds_exact_terms_and_dense_stays_default(self):
        import numpy as np
        from django.conf import settings
        from langchain_core.documents import Document as LCDocument
        from .services import rag_service as rs
        self.assertEqual(settings.RAG_RETRIEVAL_MODE, "dense")
        docs = [LCDocument(page_content=t, metadata={"chunk_id": f"c{i}"}) for i, t in enumerate(
            ["alpha beta gamma", "delta epsilon zeta", "the Gemma4 model proposes additions"])]
        embeddings = np.array([[1.0, 0.0], [0.5, 0.866], [0.95, 0.312]])
        service = MagicMock()
        service.search_dense.return_value = []
        service.client.collection_exists.return_value = False
        with patch.object(rs.RagService, "get_instance", return_value=service):
            rag = rs.DocumentRAG(1, docs, embeddings=embeddings)
            rag.embed = lambda *_a, **_k: np.array([1.0, 0.0])
            dense = rag.hybrid_search("Gemma4 proposes", top_k=1, mode="dense")
            convex = rag.hybrid_search("Gemma4 proposes", top_k=1, mode="convex")
        self.assertEqual(dense[0][0].metadata["chunk_id"], "c0")
        self.assertEqual(convex[0][0].metadata["chunk_id"], "c2")

    def test_rerank_reorders_children_before_expansion(self):
        import numpy as np
        from langchain_core.documents import Document as LCDocument
        from .services import rag_service as rs
        docs = [LCDocument(page_content=t, metadata={"chunk_id": f"c{i}"}) for i, t in enumerate(
            ["alpha beta", "gamma delta", "the answer passage"])]
        service = MagicMock()
        service.search_dense.return_value = []
        service.client.collection_exists.return_value = False
        reranker = MagicMock()
        reranker.rerank.side_effect = lambda q, texts, **k: [10.0 if "answer" in t else 0.0 for t in texts]
        with patch.object(rs.RagService, "get_instance", return_value=service), \
                patch.object(rs, "get_reranker", return_value=reranker):
            rag = rs.DocumentRAG(1, docs, embeddings=np.array([[1.0, 0.0], [0.9, 0.1], [0.0, 1.0]]))
            rag.embed = lambda *_a, **_k: np.array([1.0, 0.0])
            plain = rag.hybrid_search("question", top_k=1, mode="dense")
            reranked = rag.hybrid_search("question", top_k=1, mode="dense", rerank=True)
        self.assertEqual(plain[0][0].metadata["chunk_id"], "c0")
        self.assertEqual(reranked[0][0].metadata["chunk_id"], "c2")
        self.assertEqual(reranked[0][0].metadata["dense_score"], 0.0)  # dense score kept, not the rerank score

    @override_settings(RAG_MIN_SIMILARITY_SCORE=0.80)
    def test_accurate_mode_gates_on_normal_retrieval_and_reranks_after(self):
        res, rag, _ = self._query("Explain something unrelated.", [self._chunk(score=0.5)])
        self.assertNotIn("reranked", res)
        from .services import rag_service as rs
        rag = MagicMock()
        rag.documents = [self._chunk()[0]]
        rag.hybrid_search.return_value = [self._chunk(score=0.5)]
        with patch.object(rs, "get_or_create_rag", return_value=rag), \
                patch.object(rs, "screen_question", return_value=None), \
                patch.object(rs, "_generate", return_value=("A", "m")):
            refused = rs.query_document(1, "x.pdf", "Explain something unrelated.", "T", accurate=True)
        self.assertEqual(refused["sources"], [])
        self.assertEqual(rag.hybrid_search.call_count, 1)  # gate refused before any reranking
        self.assertNotIn("rerank", rag.hybrid_search.call_args.kwargs)

        rag.hybrid_search.reset_mock()
        rag.hybrid_search.return_value = [self._chunk(score=0.9)]
        with patch.object(rs, "get_or_create_rag", return_value=rag), \
                patch.object(rs, "screen_question", return_value=None), \
                patch.object(rs, "_generate", return_value=("A", "m")):
            res = rs.query_document(1, "x.pdf", "What is the result?", "T", accurate=True)
        self.assertEqual(rag.hybrid_search.call_count, 2)
        self.assertTrue(rag.hybrid_search.call_args.kwargs["rerank"])
        self.assertTrue(res["reranked"])

        rag.hybrid_search.reset_mock()
        rag.hybrid_search.side_effect = [[self._chunk(score=0.9)], RuntimeError("no model")]
        with patch.object(rs, "get_or_create_rag", return_value=rag), \
                patch.object(rs, "screen_question", return_value=None), \
                patch.object(rs, "_generate", return_value=("A", "m")):
            res = rs.query_document(1, "x.pdf", "What is the result?", "T", accurate=True)
        self.assertFalse(res["reranked"])
        self.assertTrue(res["sources"])  # normal retrieval used


class EmbeddedQdrantRecreateTests(SimpleTestCase):
    """Re-indexing in embedded Qdrant must start from an empty collection: on Windows the old
    SQLite file survived delete_collection, so stale 384-dim rows reloaded into the recreated
    768-dim collection, the upsert failed, and every retry then failed until a restart."""

    def setUp(self):
        import random
        import shutil

        from .services.rag_service import RagService

        self.path = tempfile.mkdtemp(prefix="qdrant_recreate_")
        self.addCleanup(shutil.rmtree, self.path, ignore_errors=True)
        self.svc = RagService(storage_path=self.path, embedding_model_name="google/embeddinggemma-300m")
        self.addCleanup(self.svc.client.close)
        self.svc._embed_texts = lambda texts, is_query=False: [[random.random() for _ in range(768)] for _ in texts]
        self.chunks = [
            {"text": f"t{i}", "document_id": "x", "chunk_id": i, "parent_id": "p0", "parent_text": "P",
             "strategy": "hierarchical"}
            for i in range(5)
        ]

    def _old_collection(self, n=3):
        import random

        from qdrant_client import models as qm

        self.svc.client.create_collection("doc_x", vectors_config=qm.VectorParams(size=384, distance=qm.Distance.COSINE))
        self.svc.client.upsert(
            "doc_x", [qm.PointStruct(id=i, vector=[random.random() for _ in range(384)], payload={}) for i in range(n)]
        )

    def test_stale_rows_on_disk_do_not_reload_into_the_new_collection(self):
        import sqlite3

        from qdrant_client import models as qm

        self._old_collection()
        db = os.path.join(self.path, "collection", "doc_x", "storage.sqlite")
        con = sqlite3.connect(db)
        stale = con.execute("select * from points").fetchall()
        con.close()
        # the in-memory copy forgets the rows while they stay on disk
        self.svc.client._client.collections["doc_x"].delete(qm.FilterSelector(filter=qm.Filter()))
        con = sqlite3.connect(db)
        con.executemany("insert into points values (?, ?)", stale)
        con.commit()
        con.close()

        self.assertEqual(self.svc.index_chunks("doc_x", self.chunks, recreate=True), 5)
        self.assertEqual(self.svc.client.count("doc_x").count, 5)

    def test_reindex_recovers_from_a_collection_broken_by_a_failed_write(self):
        from qdrant_client import models as qm

        # The state of the failing server: a plain delete/recreate reloaded the old 384-dim rows,
        # the 768-dim upsert failed half-way, and the collection stayed broken in memory.
        self._old_collection()
        client = self.svc.client
        client.delete_collection("doc_x")
        client.create_collection("doc_x", vectors_config=qm.VectorParams(size=768, distance=qm.Distance.COSINE))
        if client.count("doc_x").count:  # stale rows reloaded (Windows keeps the SQLite file open)
            with self.assertRaises(ValueError):
                client.upsert("doc_x", [qm.PointStruct(id=90 + i, vector=[0.1] * 768, payload={}) for i in range(3)])

        self.assertEqual(self.svc.index_chunks("doc_x", self.chunks, recreate=True), 5)
        self.assertEqual(self.svc.client.count("doc_x").count, 5)
