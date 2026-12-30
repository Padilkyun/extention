import functools
import html
import http.server
import json
import os
import re
import socketserver
import subprocess
import sys
import tempfile
import threading

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))

CHROME_CANDIDATES = [
    r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
    r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
    r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
]


def find_browser():
    for p in CHROME_CANDIDATES:
        if os.path.exists(p):
            return p
    raise FileNotFoundError("Chrome or Edge executable not found.")


class MockOpenAIAndStaticHandler(http.server.SimpleHTTPRequestHandler):
    def log_message(self, format, *args):
        pass  # Quiet logs during test output

    def _send_json(self, status, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path == "/v1/models":
            auth = self.headers.get("Authorization", "")
            if auth == "Bearer bad-key":
                return self._send_json(401, {"error": {"message": "Invalid API key"}})
            return self._send_json(
                200,
                {
                    "object": "list",
                    "data": [
                        {"id": "custom-gpt-4o"},
                        {"id": "qwen2.5:14b"},
                        {"id": "deepseek-chat"},
                    ],
                },
            )
        return super().do_GET()

    def do_POST(self):
        if self.path == "/v1/chat/completions":
            auth = self.headers.get("Authorization", "")
            if auth == "Bearer bad-key":
                return self._send_json(401, {"error": {"message": "Unauthorized custom key"}})

            length = int(self.headers.get("Content-Length", "0"))
            raw = self.rfile.read(length).decode("utf-8")
            req = json.loads(raw) if raw else {}
            messages = req.get("messages", [])
            last_text = messages[-1].get("content", "") if messages else ""

            if "TRIGGER_SSE" in str(last_text):
                sse_body = (
                    'data: {"choices":[{"delta":{"content":"OK "}}]}\n\n'
                    'data: {"choices":[{"delta":{"content":"SSE"},"finish_reason":"stop"}]}\n\n'
                    'data: [DONE]\n\n'
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Content-Length", str(len(sse_body)))
                self.end_headers()
                self.wfile.write(sse_body)
                return

            if "TRIGGER_TRAILING" in str(last_text):
                trailing_body = (
                    '{"id":"1","choices":[{"message":{"role":"assistant","content":"OK TRAILING"}}]}'
                    '{"extra":"trailing_metadata"}'
                ).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(trailing_body)))
                self.end_headers()
                self.wfile.write(trailing_body)
                return

            if "TRIGGER_TOOL" in str(last_text) and req.get("tools"):
                return self._send_json(
                    200,
                    {
                        "id": "chatcmpl-mock-1",
                        "choices": [
                            {
                                "index": 0,
                                "finish_reason": "tool_calls",
                                "message": {
                                    "role": "assistant",
                                    "content": None,
                                    "tool_calls": [
                                        {
                                            "id": "call_mock_1",
                                            "type": "function",
                                            "function": {
                                                "name": "get_page_state",
                                                "arguments": "{}",
                                            },
                                        }
                                    ],
                                },
                            }
                        ],
                    },
                )

            return self._send_json(
                200,
                {
                    "id": "chatcmpl-mock-2",
                    "choices": [
                        {
                            "index": 0,
                            "finish_reason": "stop",
                            "message": {"role": "assistant", "content": "OK"},
                        }
                    ],
                },
            )

        return self._send_json(404, {"error": {"message": f"Unknown POST {self.path}"}})


def main():
    browser = find_browser()
    handler = functools.partial(MockOpenAIAndStaticHandler, directory=ROOT)

    with socketserver.ThreadingTCPServer(("127.0.0.1", 0), handler) as httpd:
        httpd.daemon_threads = True
        port = httpd.server_address[1]
        thread = threading.Thread(target=httpd.serve_forever, daemon=True)
        thread.start()

        url = f"http://127.0.0.1:{port}/tests/test_runner.html"
        try:
            with tempfile.TemporaryDirectory(prefix="tabpilot-browser-tests-") as profile:
                cmd = [
                    browser,
                    "--headless=new",
                    "--disable-gpu",
                    "--no-sandbox",
                    f"--user-data-dir={profile}",
                    "--virtual-time-budget=10000",
                    "--dump-dom",
                    url,
                ]
                proc = subprocess.run(cmd, capture_output=True, text=True, timeout=30)
        except subprocess.TimeoutExpired:
            print("Browser tests timed out after 30 seconds.")
            sys.exit(1)
        finally:
            httpd.shutdown()

    if proc.returncode != 0:
        print("Browser exited with error:", proc.stderr)
        sys.exit(proc.returncode)

    match = re.search(r'<pre id="test-results">([\s\S]*?)</pre>', proc.stdout)
    if not match:
        print("Could not find #test-results in dumped DOM.")
        print(proc.stdout[:1000])
        sys.exit(1)

    raw_json = html.unescape(match.group(1)).strip()
    try:
        report = json.loads(raw_json)
    except json.JSONDecodeError:
        print("Browser test report is incomplete:", repr(raw_json[:1000]))
        if proc.stderr:
            print("Browser stderr:", proc.stderr[-2000:])
        sys.exit(1)
    print(f"Browser Tests: {report['passed']} passed, {report['failed']} failed")
    for item in report["results"]:
        status = "PASS" if item["ok"] else "FAIL"
        line = f"  [{status}] {item['name']}"
        if not item["ok"]:
            line += f" -> {item.get('error')}"
        print(line)

    if report["failed"] > 0:
        sys.exit(1)


if __name__ == "__main__":
    main()
