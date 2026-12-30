import json
import os
import re
import unittest

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))


def read_text(rel_path):
    with open(os.path.join(ROOT, rel_path), "r", encoding="utf-8") as f:
        return f.read()


class TestExtensionIntegrity(unittest.TestCase):
    def test_manifest_and_assets_exist(self):
        manifest = json.loads(read_text("manifest.json"))
        self.assertEqual(manifest["manifest_version"], 3)
        self.assertIn("sidePanel", manifest["permissions"])
        self.assertIn("scripting", manifest["permissions"])
        self.assertIn("storage", manifest["permissions"])

        required_paths = [
            manifest["background"]["service_worker"],
            manifest["side_panel"]["default_path"],
            manifest["icons"]["16"],
            manifest["icons"]["48"],
            manifest["icons"]["128"],
            "content.js",
            "lib/openai-client.js",
            "lib/chat-response.js",
            "lib/ocr-engine.js",
            "lib/ocr/tesseract.min.js",
            "lib/ocr/worker.min.js",
            "lib/ocr/tesseract-core-lstm.wasm.js",
            "lib/ocr/eng.traineddata.gz",
            "lib/pdf-knowledge.js",
            "lib/pdfjs/pdf.mjs",
            "lib/pdfjs/pdf.worker.mjs",
            "lib/pdfjs/LICENSE",
            "sidepanel/sidepanel.css",
            "sidepanel/sidepanel.js",
        ]
        for rel in required_paths:
            full = os.path.join(ROOT, rel)
            self.assertTrue(os.path.exists(full), f"Missing file: {rel}")
            self.assertGreater(os.path.getsize(full), 0, f"Empty file: {rel}")

        csp = manifest["content_security_policy"]["extension_pages"]
        self.assertIn("'wasm-unsafe-eval'", csp)
        self.assertIn("worker-src 'self'", csp)

    def test_sidepanel_dom_ids_match_html(self):
        html = read_text("sidepanel/sidepanel.html")
        js = read_text("sidepanel/sidepanel.js")

        html_ids = set(re.findall(r'id="([^"]+)"', html))
        js_ids = set(re.findall(r"document\.getElementById\(['\"]([^'\"]+)['\"]\)", js))

        missing = js_ids - html_ids
        self.assertFalse(missing, f"JS references missing HTML IDs: {missing}")
        self.assertIn('id="chatContextNotice"', html)

    def test_processing_indicator_is_accessible_animated_and_localized(self):
        html = read_text("sidepanel/sidepanel.html")
        js = read_text("sidepanel/sidepanel.js")
        css = read_text("sidepanel/sidepanel.css")

        self.assertIn('<html lang="id">', html)
        self.assertIn("function createProcessingBubble()", js)
        self.assertIn("aria-live', 'polite'", js)
        self.assertIn(".processing-message::after", css)
        self.assertIn("@keyframes processing-spin", css)
        self.assertIn("@media (prefers-reduced-motion: reduce)", css)

    def test_sidepanel_to_background_messages_handled(self):
        sp_js = read_text("sidepanel/sidepanel.js")
        bg_js = read_text("background.js")

        sent_types = set(re.findall(r"sendBg\(\{\s*type:\s*['\"]([A-Z0-9_]+)['\"]", sp_js))
        handled_types = set(re.findall(r"case\s+['\"]([A-Z0-9_]+)['\"]\s*:", bg_js))

        missing = sent_types - handled_types
        self.assertFalse(missing, f"Sidepanel sends unhandled background message types: {missing}")

    def test_background_to_content_messages_handled(self):
        bg_js = read_text("background.js")
        ct_js = read_text("content.js")

        sent_types = set(re.findall(r"sendToTab\([^,]+,\s*\{\s*type:\s*['\"]([A-Z0-9_]+)['\"]", bg_js))
        handled_types = set(re.findall(r"case\s+['\"]([A-Z0-9_]+)['\"]\s*:", ct_js))

        missing = sent_types - handled_types
        self.assertFalse(missing, f"Background sends unhandled content message types: {missing}")

    def test_local_ocr_is_wired_into_chat_automation_and_background(self):
        sp_js = read_text("sidepanel/sidepanel.js")
        bg_js = read_text("background.js")
        content_js = read_text("content.js")

        self.assertIn("runLocalOcr", sp_js)
        self.assertIn("EXTRACT_TAB_IMAGES", sp_js)
        self.assertIn("ocrContext: ocr.context", sp_js)
        self.assertIn("EXTRACT_VISIBLE_IMAGES", content_js)
        self.assertIn("case 'EXTRACT_TAB_IMAGES'", bg_js)
        self.assertIn("message.ocrContext", bg_js)
        self.assertIn("GET_TAB_PDFS", sp_js)
        self.assertIn("message.pdfContext", bg_js)

    def test_automation_step_limit_can_be_configured_up_to_200(self):
        html = read_text("sidepanel/sidepanel.html")
        sidepanel_js = read_text("sidepanel/sidepanel.js")
        background_js = read_text("background.js")

        self.assertIn('id="maxStepsInput" min="1" max="200"', html)
        self.assertIn("Math.min(Math.max(Number(settings.maxSteps) || 15, 1), 200)", background_js)
        self.assertIn("parseInt(maxStepsInput.value, 10) || 15, 1), 200)", sidepanel_js)

    def test_automation_memory_is_local_scoped_and_clearable(self):
        background_js = read_text("background.js")
        sidepanel_html = read_text("sidepanel/sidepanel.html")
        sidepanel_js = read_text("sidepanel/sidepanel.js")

        self.assertIn("chrome.storage.local.get('automationMemories')", background_js)
        self.assertIn("chrome.storage.local.set({ automationMemories: filtered.slice(0, 5) })", background_js)
        self.assertIn("memory.origin === currentOrigin", background_js)
        self.assertIn("case 'CLEAR_AUTOMATION_MEMORY'", background_js)
        self.assertIn('id="clearAutomationMemoryBtn"', sidepanel_html)
        self.assertIn("type: 'CLEAR_AUTOMATION_MEMORY'", sidepanel_js)

    def test_chat_and_automation_share_bounded_context_and_results(self):
        sidepanel_html = read_text("sidepanel/sidepanel.html")
        sidepanel_js = read_text("sidepanel/sidepanel.js")
        background_js = read_text("background.js")

        self.assertIn('id="chatAutomateBtn"', sidepanel_html)
        self.assertIn("chatContext: getRecentChatContext()", sidepanel_js)
        self.assertIn("addChatHistoryMessage('assistant', summary)", sidepanel_js)
        self.assertIn("chatContext: Array.isArray(message.chatContext)", background_js)
        self.assertIn("slice(-6)", background_js)
        self.assertIn("function compactAutomationMessages", background_js)

    def test_chat_routes_browser_actions_to_automation(self):
        sidepanel_js = read_text("sidepanel/sidepanel.js")
        background_js = read_text("background.js")

        self.assertIn("type: 'CLASSIFY_CHAT_INTENT'", sidepanel_js)
        self.assertIn("if (route === 'automation')", sidepanel_js)
        self.assertIn("startAutomation(prompt, { chatContext })", sidepanel_js)
        self.assertIn("case 'CLASSIFY_CHAT_INTENT'", background_js)
        self.assertIn("async function classifyChatIntent(history)", background_js)
        self.assertIn("Choose AUTOMATE only when the user asks you to perform an action", background_js)
        self.assertIn("return match[1].toLowerCase()", background_js)

    def test_automation_can_create_downloadable_documents(self):
        background_js = read_text("background.js")
        sidepanel_js = read_text("sidepanel/sidepanel.js")

        self.assertIn("name: 'create_document'", background_js)
        self.assertIn("30000-character limit", background_js)
        self.assertIn("status: 'document_created'", background_js)
        self.assertIn("msg.status === 'document_created'", sidepanel_js)
        self.assertIn("link.download = msg.filename", sidepanel_js)

    def test_automation_cancellation_and_step_limit_are_reported_truthfully(self):
        background_js = read_text("background.js")
        sidepanel_js = read_text("sidepanel/sidepanel.js")

        self.assertIn("if (!signal.aborted) throw err;", background_js)
        self.assertNotIn("ok: false, stopped: true", background_js)
        self.assertIn("status: 'limit_reached'", background_js)
        self.assertIn("completed: false, limitReached: true", background_js)
        self.assertIn("msg.status === 'limit_reached'", sidepanel_js)
        self.assertIn("Otomatisasi belum selesai", sidepanel_js)
        self.assertIn("Gagal mengambil dokumen PDF:", sidepanel_js)

    def test_chat_keeps_extraction_details_out_of_conversation(self):
        sp_js = read_text("sidepanel/sidepanel.js")
        bg_js = read_text("background.js")

        self.assertIn("setChatContextNotice", sp_js)
        self.assertIn("Sebagian isi tab atau PDF tidak dapat dibaca", sp_js)
        self.assertNotIn("Some local document extraction failed", sp_js)
        self.assertIn("processingBubble.remove()", sp_js)
        self.assertNotIn("thinkingBubble.className = 'msg error'", sp_js)
        self.assertIn("Do not mention internal extraction", bg_js)
        self.assertIn("stripReasoningTags(reply.content)", sp_js)
        self.assertIn("Never expose private reasoning", bg_js)
        self.assertNotIn("Error extracting content:", bg_js)
        self.assertNotIn("Could not read initial tab state:", bg_js)

    def test_pdf_text_and_scanned_page_extraction_is_local(self):
        pdf_js = read_text("lib/pdf-knowledge.js")
        background_js = read_text("background.js")
        sidepanel_js = read_text("sidepanel/sidepanel.js")

        self.assertIn("getDocument", pdf_js)
        self.assertIn("runLocalOcr(canvas, {", pdf_js)
        self.assertIn("GlobalWorkerOptions.workerSrc", pdf_js)
        self.assertIn("getPdfSourceUrl", background_js)
        self.assertIn("parsed.searchParams.get('file')", background_js)
        self.assertIn("extractPdfKnowledge(blob", sidepanel_js)
        self.assertIn("maxPages: 30", sidepanel_js)
        self.assertIn("30 * 1024 * 1024", sidepanel_js)
        self.assertIn("credentials: isLocalFile ? 'omit' : 'include'", sidepanel_js)
        self.assertIn("if (!response.ok && !isLocalFile)", sidepanel_js)
        self.assertNotIn("if (pdf.url.startsWith('file:'))", sidepanel_js)


if __name__ == "__main__":
    unittest.main(verbosity=2)
