#!/usr/bin/env python3
"""Convert a locally saved Zhihuishu HAR into a self-contained HTML document."""
import argparse
import base64
import binascii
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
import html
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import sys
import tempfile
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener

EXAM_HOST = "taurusexam-api.zhihuishu.com"
EXAM_PATH = "/taurusExam/gateway/t/v1/student/doExam"
IMAGE_HOSTS = frozenset({"image.zhihuishu.com", "hike-export.oss-cn-hangzhou.aliyuncs.com"})
MAX_IMAGE_BYTES = 10 * 1024 * 1024
ALLOWED_TAGS = frozenset("p div span br strong b em i u s sub sup ul ol li table thead tbody tr td th blockquote pre code h1 h2 h3 h4 hr".split())
BLOCKED_TAGS = frozenset("script style iframe object embed svg math form input button video audio link meta template".split())
VOID_TAGS = frozenset("br hr img input embed link meta".split())


class ExportError(ValueError):
    pass


@dataclass(frozen=True)
class Question:
    kind: str
    content: str
    options: tuple[str, ...]
    score: str = ""


@dataclass(frozen=True)
class Section:
    title: str
    questions: tuple[Question, ...]


@dataclass(frozen=True)
class Exam:
    title: str
    sections: tuple[Section, ...]

    @property
    def questions(self):
        return tuple(q for section in self.sections for q in section.questions)


@dataclass(frozen=True)
class ExportReport:
    questions: int
    options: int
    images: int
    embedded: int
    missing: int
    from_har: int
    downloaded: int


def number(value):
    if isinstance(value, bool) or not re.fullmatch(r"\d+", str(value)):
        raise ExportError("试卷计数或分组序号无效")
    return int(value)


def is_exam_response(entry):
    try:
        u = urlsplit(entry["request"]["url"])
        return (u.scheme == "https" and u.netloc == EXAM_HOST and u.path == EXAM_PATH
                and entry["response"]["status"] == 200)
    except (AttributeError, KeyError, TypeError, ValueError):
        return False


def read_har(path):
    try:
        with Path(path).open(encoding="utf-8-sig") as stream:
            entries = json.load(stream)["log"]["entries"]
    except (OSError, ValueError, KeyError, TypeError) as exc:
        raise ExportError("无法读取有效的 HAR 文件") from exc
    if not isinstance(entries, list):
        raise ExportError("HAR 的 entries 格式不正确")
    return entries


def response_json(entry):
    c = entry["response"]["content"]
    text = c["text"]
    if c.get("encoding") == "base64":
        text = base64.b64decode(text, validate=True).decode("utf-8")
    return json.loads(text)


def parse_exam(entries):
    """Use the latest captured, successful full-exam response."""
    candidate = None
    for entry in entries:
        if is_exam_response(entry):
            try:
                response = response_json(entry)
            except (KeyError, TypeError, ValueError, UnicodeError, binascii.Error):
                # Do not silently reuse a previous exam if the last response has no body.
                candidate = None
                continue
            if isinstance(response, dict) and str(response.get("status")) == "200":
                candidate = response.get("rt")
    if candidate is None:
        raise ExportError("未找到完整试卷响应（目前支持 doExam 整卷格式）")
    try:
        exam = candidate["examBase"]
        raw_parts = exam["workExamParts"]
        if not isinstance(raw_parts, list) or not raw_parts:
            raise ExportError("缺少试卷分组")
        parts = sorted(raw_parts, key=lambda p: number(p["startSort"]))
        if len({number(p["startSort"]) for p in parts}) != len(parts):
            raise ExportError("试卷分组序号重复")
        ids, sections = set(), []
        for index, part in enumerate(parts, 1):
            raw_questions = part["questionDtos"]
            if not isinstance(raw_questions, list) or len(raw_questions) != number(part["questionCount"]):
                raise ExportError("分组题量与响应不一致")
            questions = []
            for q in raw_questions:
                eid = q["eid"]
                if not isinstance(eid, str) or not eid or eid in ids:
                    raise ExportError("题目标识缺失或重复")
                ids.add(eid)
                if q.get("questionChildrens"):
                    raise ExportError("暂不支持含子题的组合题")
                kind, content = q["questionType"]["name"], q["name"]
                raw_options = q.get("questionOptions")
                if raw_options is None:
                    raw_options = []
                if not isinstance(kind, str) or not isinstance(content, str) or not isinstance(raw_options, list):
                    raise ExportError("题目格式无效")
                options = tuple(o["content"] for o in raw_options)
                if not all(isinstance(o, str) for o in options):
                    raise ExportError("选项格式无效")
                if kind in {"单选题", "多选题", "判断题"} and not options:
                    raise ExportError("选择题或判断题缺少选项")
                score = str(q.get("questionScore", ""))
                if not re.fullmatch(r"\d+(?:\.\d+)?", score):
                    score = ""
                questions.append(Question(kind, content, options, score))
            kinds = {q.kind for q in questions}
            label = next(iter(kinds)) if len(kinds) == 1 else "混合题型"
            sections.append(Section(f"第 {index} 部分 · {label}", tuple(questions)))
        if not ids or len(ids) != number(exam["problemNum"]):
            raise ExportError("试卷题量与响应不一致")
        if exam.get("ttfUrl"):
            raise ExportError("试卷使用自定义字体，暂无法保证题目文字正确")
        title = exam.get("name")
        title = title.strip() if isinstance(title, str) and title.strip() else "智慧树试卷"
        return Exam(title, tuple(sections))
    except (KeyError, TypeError, AttributeError, IndexError) as exc:
        raise ExportError("整卷响应结构不完整") from exc


def allowed_image_url(url):
    try:
        u = urlsplit(url)
        return (u.scheme == "https" and u.netloc.lower() in IMAGE_HOSTS and not u.fragment
                and not u.query and not any(ord(c) < 32 or ord(c) == 127 for c in url))
    except (ValueError, AttributeError, TypeError):
        return False


def image_mime(data):
    """Recognize supported raster signatures, independently of HTTP Content-Type."""
    if not data or len(data) > MAX_IMAGE_BYTES:
        return None
    if data.startswith(b"\x89PNG\r\n\x1a\n") and len(data) >= 33 and data[-12:-8] == b"\0\0\0\0" and data[-8:-4] == b"IEND":
        return "image/png"
    if data.startswith(b"\xff\xd8\xff") and data.endswith(b"\xff\xd9"):
        return "image/jpeg"
    if data.startswith((b"GIF87a", b"GIF89a")) and len(data) >= 14 and data.endswith(b";"):
        return "image/gif"
    if data.startswith(b"RIFF") and data[8:12] == b"WEBP" and len(data) >= 20 and int.from_bytes(data[4:8], "little") + 8 == len(data):
        return "image/webp"
    return None


def image_data_uri(data):
    mime = image_mime(data)
    if mime:
        return f"data:{mime};base64," + base64.b64encode(data).decode("ascii")
    return None


def decode_base64(text):
    if not isinstance(text, str) or len(text) > (MAX_IMAGE_BYTES * 4 // 3 + 8):
        return None
    try:
        return base64.b64decode(text, validate=True)
    except (ValueError, binascii.Error):
        return None


def inline_image(src):
    match = re.fullmatch(r"data:image/(?:png|jpeg|gif|webp);base64,([A-Za-z0-9+/=]+)", src, re.I)
    return image_data_uri(decode_base64(match.group(1))) if match else None


class SafeContent(HTMLParser):
    """Rebuild question markup using safe tags, never copy source attributes."""
    def __init__(self, images=None):
        super().__init__(convert_charrefs=True)
        self.images = images or {}
        self.sources, self.output, self.blocked = [], [], []
        self.embedded = 0

    def handle_starttag(self, tag, attrs):
        if self.blocked:
            if tag in BLOCKED_TAGS and tag not in VOID_TAGS:
                self.blocked.append(tag)
            return
        if tag in BLOCKED_TAGS:
            if tag not in VOID_TAGS:
                self.blocked.append(tag)
        elif tag == "img":
            src = dict(attrs).get("src") or ""
            self.sources.append(src)
            data = self.images.get(src) or inline_image(src)
            if data:
                self.embedded += 1
                self.output.append(f'<img src="{data}" alt="题目图片">')
            else:
                self.output.append('<span class="missing">[图片未能保存]</span>')
        elif tag in ALLOWED_TAGS:
            self.output.append(f"<{tag}>")
        else:
            # Preserve unrecognized raw text, such as C include headers.
            self.output.append(html.escape(self.get_starttag_text()))

    def handle_startendtag(self, tag, attrs):
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS:
            self.handle_endtag(tag)

    def handle_endtag(self, tag):
        if self.blocked:
            if tag == self.blocked[-1]:
                self.blocked.pop()
        elif tag in ALLOWED_TAGS and tag not in VOID_TAGS:
            self.output.append(f"</{tag}>")

    def handle_data(self, data):
        if not self.blocked:
            self.output.append(html.escape(data))

    def handle_comment(self, data):
        pass


def parse_content(content, images=None):
    parser = SafeContent(images)
    parser.feed(content)
    parser.close()
    return parser


def collect_sources(exam):
    return list(dict.fromkeys(
        src for q in exam.questions for content in (q.content, *q.options)
        for src in parse_content(content).sources
    ))


def har_images(entries, sources):
    wanted = set(sources)
    images = {}
    for entry in entries:
        try:
            url = entry["request"]["url"]
            if url not in wanted or url in images:
                continue
            response = entry["response"]
            c = response["content"]
            if response["status"] not in (200, 304) or c.get("encoding") != "base64":
                continue
            data = image_data_uri(decode_base64(c.get("text")))
            if data:
                images[url] = data
        except (KeyError, TypeError, AttributeError):
            continue
    return images


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def download_image(url):
    if not allowed_image_url(url):
        return None
    # No cookies, authorization, referrer, or headers copied from the HAR.
    opener = build_opener(NoRedirect())
    for attempt in range(2):
        try:
            request = Request(url, headers={"Accept": "image/png,image/jpeg,image/gif,image/webp"}, method="GET")
            with opener.open(request, timeout=12) as response:
                if response.status != 200:
                    return None
                data = response.read(MAX_IMAGE_BYTES + 1)
                return image_data_uri(data)
        except HTTPError as exc:
            # In particular, never retry or bypass authorization failures.
            if exc.code not in (502, 503, 504):
                return None
        except (URLError, TimeoutError, OSError, ValueError):
            pass
    return None


def resolve_images(entries, sources, offline=False, downloader=download_image):
    images = har_images(entries, sources)
    from_har = len(images)
    queue = [url for url in sources if url not in images and allowed_image_url(url)]
    if not offline and queue:
        with ThreadPoolExecutor(max_workers=min(5, len(queue))) as pool:
            for url, data in zip(queue, pool.map(downloader, queue)):
                if data:
                    images[url] = data
    return images, from_har, len(images) - from_har


CSS = """*{box-sizing:border-box}body{max-width:860px;margin:0 auto;padding:32px 24px;font:16px/1.7 system-ui,-apple-system,sans-serif;color:#202124;background:#fff}h1{font-size:25px;line-height:1.35;margin:0 0 16px}h2{font-size:20px;margin:28px 0 8px;padding:10px 0;border-bottom:2px solid #303030}h3{font-size:15px;font-weight:650;color:#444;margin:0 0 10px}article{padding:18px 0;border-bottom:1px solid #ddd}ol{padding-left:2em;margin:.5em 0}li{padding-left:.2em;margin:.35em 0}.stem,li,pre{white-space:pre-wrap;overflow-wrap:anywhere}img{max-width:100%;height:auto;vertical-align:middle}.stem p,li p{margin:.2em 0}.notice{margin:0 0 22px;padding:12px 14px;background:#f3f4f6;border-radius:6px;font-size:14px}.missing{display:inline-block;border:1px dashed #9a6b33;color:#775321;font-size:13px;padding:3px 8px;border-radius:4px}table{border-collapse:collapse}td,th{border:1px solid #bbb;padding:5px}@media print{body{padding:0}article{break-inside:avoid}h2{break-after:avoid}}"""


def render_html(exam, images, from_har, downloaded):
    body, number, options, refs, embedded = [], 0, 0, 0, 0
    def content(value):
        nonlocal refs, embedded
        parsed = parse_content(value, images)
        refs += len(parsed.sources)
        embedded += parsed.embedded
        return "".join(parsed.output)
    for section in exam.sections:
        body.append(f"<section><h2>{html.escape(section.title)}（{len(section.questions)} 道）</h2>")
        for q in section.questions:
            number += 1
            score = f" · {q.score} 分" if q.score else ""
            body.append(f'<article><h3>{number}. {html.escape(q.kind)}{score}</h3><div class="stem">{content(q.content)}</div>')
            if q.options:
                body.append('<ol type="A">')
                for option in q.options:
                    options += 1
                    body.append("<li>" + content(option) + "</li>")
                body.append("</ol>")
            body.append("</article>")
        body.append("</section>")
    report = ExportReport(number, options, refs, embedded, refs - embedded, from_har, downloaded)
    notice = f"共 {number} 道题、{options} 个选项；图片已嵌入 {embedded}/{refs} 张。"
    if report.missing:
        notice += f"{report.missing} 张缺失图片已在原位置标记。"
    notice += "未包含个人作答、答案或解析。"
    title = html.escape(exam.title)
    document = ('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
                '<meta name="viewport" content="width=device-width,initial-scale=1">'
                '<meta http-equiv="Content-Security-Policy" content="default-src &apos;none&apos;; img-src data:; style-src &apos;unsafe-inline&apos;">'
                f'<title>{title}</title><style>{CSS}</style></head><body><header><h1>{title}</h1>'
                f'<p class="notice">{html.escape(notice)}</p></header>' + "".join(body) + "</body></html>\n")
    return document, report


def export_har(entries, offline=False, downloader=download_image):
    exam = parse_exam(entries)
    sources = collect_sources(exam)
    images, from_har, downloaded = resolve_images(entries, sources, offline, downloader)
    document, report = render_html(exam, images, from_har, downloaded)
    return exam, document, report


def filename(title):
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f\x7f]', "_", title).strip(" .")[:100].rstrip(" .")
    return (name or "智慧树试卷") + ".html"


def write_html(path, document):
    path = Path(path)
    # Replace the destination only after the complete document has been written.
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            stream.write(document)
        except BaseException:
            temp.unlink(missing_ok=True)
            raise
    try:
        temp.replace(path)
    finally:
        temp.unlink(missing_ok=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description="将智慧树 HAR 转换为单文件 HTML")
    parser.add_argument("har", type=Path, help="包含响应内容的 HAR 文件")
    parser.add_argument("-o", "--output", type=Path, help="输出路径（默认与 HAR 同目录）")
    parser.add_argument("--offline", action="store_true", help="只使用 HAR 内的图片，不发出网络请求")
    args = parser.parse_args(argv)
    try:
        entries = read_har(args.har)
        exam = parse_exam(entries)
        output = args.output or args.har.with_name(filename(exam.title))
        if output.suffix.lower() != ".html" or output.resolve() == args.har.resolve():
            raise ExportError("输出路径必须是独立的 .html 文件")
        sources = collect_sources(exam)
        print(f"已解析 {len(exam.questions)} 道题，识别 {len(sources)} 个不同图片来源。", flush=True)
        images, from_har, downloaded = resolve_images(entries, sources, args.offline)
        document, report = render_html(exam, images, from_har, downloaded)
        write_html(output, document)
        print(f"已导出 {report.questions} 道题、{report.options} 个选项；图片 {report.embedded}/{report.images}（HAR 复用 {report.from_har} 个，下载 {report.downloaded} 个）。")
        if report.missing:
            print(f"注意：{report.missing} 张图片未能保存，已标记。", file=sys.stderr)
        print(f"输出：{output}")
        return 0
    except (ExportError, OSError) as exc:
        print(f"导出失败：{exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
