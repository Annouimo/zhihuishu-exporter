import base64
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import Mock, patch

import har_exporter as exporter


PNG = base64.b64decode("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWZ8AAAAASUVORK5CYII=")
URL_A = "https://image.zhihuishu.com/synthetic-a.png"
URL_B = "https://image.zhihuishu.com/synthetic-b.png"
URL_C = "https://image.zhihuishu.com/synthetic-c.png"


def question(eid, kind="单选题", stem="Synthetic stem", options=("A", "B")):
    return {"id": None, "eid": eid, "name": stem, "questionType": {"name": kind},
            "questionScore": "2", "questionChildrens": None,
            "questionOptions": [{"content": content} for content in options],
            "result": "PRIVATE_RESULT", "comments": "PRIVATE_COMMENT"}


def full_exam():
    return {"status": "200", "rt": {
        "privateId": "PRIVATE_USER",
        "examBase": {"name": "Synthetic exam", "problemNum": 3, "ttfUrl": None,
                     "workExamParts": [
                         {"startSort": 2, "questionCount": 1, "questionDtos": [
                             question("c", "判断题", "third")]},
                         {"startSort": 1, "questionCount": 2, "questionDtos": [
                             question("a", stem="first &lt; 5", options=(f'<img src="{URL_A}">', "B")),
                             question("b", stem=f'second <img src="{URL_B}">', options=(f'<img src="{URL_B}">', f'<img src="{URL_C}">'))]}
                     ]}}}


def exam_entry(payload=None, status=200):
    return {"request": {"url": f"https://{exporter.EXAM_HOST}{exporter.EXAM_PATH}",
                        "headers": [{"name": "Cookie", "value": "PRIVATE_COOKIE"}]},
            "response": {"status": status, "content": {"text": json.dumps(full_exam() if payload is None else payload)}}}


def image_entry(url, data=PNG, status=304):
    return {"request": {"url": url}, "response": {"status": status,
             "content": {"mimeType": "text/plain", "encoding": "base64",
                         "text": base64.b64encode(data).decode()}}}


class HarExportTests(unittest.TestCase):
    def test_order_counts_privacy_and_missing_images(self):
        downloader = Mock(return_value=exporter.image_data_uri(PNG))
        entries = [exam_entry(), image_entry(URL_A), image_entry(URL_C, b"not an image")]
        exam, document, report = exporter.export_har(entries, downloader=downloader)
        self.assertEqual(exam.title, "Synthetic exam")
        self.assertEqual([len(s.questions) for s in exam.sections], [2, 1])
        self.assertLess(document.index("first &lt; 5"), document.index("second"))
        self.assertLess(document.index("second"), document.index("third"))
        self.assertEqual(report, exporter.ExportReport(3, 6, 4, 4, 0, 1, 2))
        self.assertEqual({c.args[0] for c in downloader.call_args_list}, {URL_B, URL_C})
        self.assertEqual(downloader.call_count, 2)
        self.assertNotIn("PRIVATE_", document)
        self.assertNotIn("https://", document)
        self.assertEqual(document.count('src="data:image/png;base64,'), 4)

    def test_offline_uses_cache_and_never_downloads(self):
        downloader = Mock(side_effect=AssertionError("network"))
        exam, document, report = exporter.export_har([exam_entry(), image_entry(URL_A)], offline=True, downloader=downloader)
        self.assertEqual(report, exporter.ExportReport(3, 6, 4, 1, 3, 1, 0))
        self.assertEqual(document.count('class="missing"'), 3)
        downloader.assert_not_called()

    def test_unsupported_host_query_or_scheme_not_requested(self):
        downloader = Mock()
        sources = ["http://image.zhihuishu.com/x.png", "https://example.invalid/x.png",
                   "https://user@image.zhihuishu.com/x.png", URL_A + "?token=fake",
                   "https://image.zhihuishu.com:8443/x.png", URL_A+"#fragment"]
        images, from_har, downloaded = exporter.resolve_images([], sources, downloader=downloader)
        self.assertEqual((images, from_har, downloaded), ({}, 0, 0))
        downloader.assert_not_called()

    def test_latest_complete_exam_and_invalid_response(self):
        last = full_exam()
        last["rt"]["examBase"]["name"] = "Later"
        self.assertEqual(exporter.parse_exam([exam_entry(), exam_entry(last)]).title, "Later")
        for mutate in [
            lambda x: x.update(problemNum=4),
            lambda x: x.update(ttfUrl="synthetic-font"),
            lambda x: x["workExamParts"][0].update(questionCount=2),
            lambda x: x["workExamParts"][0]["questionDtos"][0].update(eid="a"),
            lambda x: x["workExamParts"][0]["questionDtos"][0].update(questionChildrens=[{}]),
            lambda x: x["workExamParts"][0]["questionDtos"][0].update(questionOptions=None),
        ]:
            payload = full_exam()
            mutate(payload["rt"]["examBase"])
            with self.subTest(mutate=mutate):
                with self.assertRaises(exporter.ExportError):
                    exporter.parse_exam([exam_entry(), exam_entry(payload)])
        broken = exam_entry()
        broken["response"]["content"] = {}
        with self.assertRaises(exporter.ExportError):
            exporter.parse_exam([exam_entry(), broken])

    def test_only_exact_endpoint_and_public_data(self):
        unrelated = exam_entry()
        unrelated["request"]["url"] += "/other"
        with self.assertRaises(exporter.ExportError):
            exporter.parse_exam([unrelated])

    def test_base64_response_json(self):
        entry = exam_entry()
        c = entry["response"]["content"]
        c["text"] = base64.b64encode(c["text"].encode()).decode()
        c["encoding"] = "base64"
        self.assertEqual(exporter.parse_exam([entry]).title, "Synthetic exam")

    def test_sanitization(self):
        src = exporter.image_data_uri(PNG)
        parser = exporter.parse_content(
            '<script>alert(1)</script><p onclick="bad()">a &amp; b<br>'
            '<iframe src="https://evil.invalid"><img src="hidden"></iframe>'
            '<img src="' + src + '" onerror="bad()"><svg><script>bad()</script></svg>'
            '<img src="data:image/svg+xml;base64,AAAA"><stdio.h></p>')
        document = "".join(parser.output)
        self.assertNotIn("alert", document)
        self.assertNotIn("onclick", document)
        self.assertNotIn("onerror", document)
        self.assertNotIn("evil.invalid", document)
        self.assertIn("a &amp; b<br>", document)
        self.assertIn("&lt;stdio.h&gt;", document)
        self.assertEqual(parser.embedded, 1)
        self.assertEqual(len(parser.sources), 2)

    def test_image_signatures_and_bounds(self):
        self.assertEqual(exporter.image_mime(PNG), "image/png")
        self.assertIsNone(exporter.image_mime(PNG[:20]))
        self.assertIsNone(exporter.image_mime(b"<svg/>"))
        self.assertIsNone(exporter.decode_base64("%%%"))
        self.assertEqual(exporter.image_mime(b"\xff\xd8\xffabc\xff\xd9"), "image/jpeg")
        self.assertEqual(exporter.image_mime(b"GIF89a" + b"\0"*8 + b";"), "image/gif")
        self.assertIsNone(exporter.image_mime(b"GIF89a"))
        webp = b"RIFF" + (12).to_bytes(4, "little") + b"WEBPVP8 " + b"\0"*4
        self.assertEqual(exporter.image_mime(webp), "image/webp")

    def test_cli_default_output_and_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            source = Path(directory)/"fixture.har"
            source.write_text(json.dumps({"log": {"entries": [exam_entry()]}}), encoding="utf-8")
            with patch("sys.stdout"), patch("sys.stderr"):
                self.assertEqual(exporter.main([str(source), "--offline"]), 0)
                self.assertTrue(source.with_name("Synthetic exam.html").is_file())
                self.assertEqual(exporter.main([str(source), "--offline", "-o", str(source)]), 1)
                source.write_text("{}", encoding="utf-8")
                self.assertEqual(exporter.main([str(source), "--offline"]), 1)

    def test_no_redirect_and_no_auth_headers(self):
        with patch.object(exporter, "build_opener") as build:
            opener = build.return_value
            response = opener.open.return_value.__enter__.return_value
            response.status = 200
            response.read.return_value = PNG
            self.assertEqual(exporter.download_image(URL_A), exporter.image_data_uri(PNG))
            req = opener.open.call_args.args[0]
            self.assertEqual(req.get_method(), "GET")
            self.assertEqual(set(req.headers), {"Accept"})
            self.assertIsInstance(build.call_args.args[0], exporter.NoRedirect)
            self.assertIsNone(build.call_args.args[0].redirect_request(req, None, 302, "", {}, URL_B))


if __name__ == "__main__":
    unittest.main()
