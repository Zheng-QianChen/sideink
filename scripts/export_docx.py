#!/usr/bin/env python3
"""
Export reviewed Markdown academic paper to Microsoft Word (.docx)
with native Word review comments (python-docx >= 1.2.0), BibTeX citation
formatting, three-line academic tables (with inline formatting & comments),
and safe LaTeX math / variable-name handling.
"""
import json
import os
import re
import sys
from urllib.parse import unquote
from typing import Dict, List, Optional, Tuple

import docx
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor


CATEGORY_LABELS = {
    "revision": "修改建议",
    "question": "疑问",
    "citation": "引用补充",
    "polish": "语言润色",
    "praise": "肯定/保留",
}


def set_cell_border(cell, **kwargs):
    tc = cell._tc
    tcPr = tc.get_or_add_tcPr()
    tcBorders = tcPr.first_child_found_in("w:tcBorders")
    if tcBorders is None:
        tcBorders = OxmlElement("w:tcBorders")
        tcPr.append(tcBorders)
    for edge in ("top", "left", "bottom", "right"):
        if edge in kwargs:
            tag = f"w:{edge}"
            el = tcBorders.find(qn(tag))
            if el is None:
                el = OxmlElement(tag)
                tcBorders.append(el)
            for k, v in kwargs[edge].items():
                el.set(qn(f"w:{k}"), str(v))


def apply_run_font(run, font_size: Optional[float] = None, bold=False, italic=False, color=None, code=False):
    run.bold = bold
    run.italic = italic
    if font_size:
        run.font.size = Pt(font_size)
    if color:
        run.font.color.rgb = color
    if code:
        run.font.name = "Consolas"
    else:
        run.font.name = "Times New Roman"
        rPr = run._r.get_or_add_rPr()
        rFonts = rPr.find(qn("w:rFonts"))
        if rFonts is None:
            rFonts = OxmlElement("w:rFonts")
            rPr.append(rFonts)
        rFonts.set(qn("w:eastAsia"), "宋体")


def _build_ooxml_rPr(font_size: Optional[float], bold: bool, italic: bool, color, code: bool):
    rPr = OxmlElement("w:rPr")
    rFonts = OxmlElement("w:rFonts")
    if code:
        rFonts.set(qn("w:ascii"), "Consolas")
        rFonts.set(qn("w:hAnsi"), "Consolas")
    else:
        rFonts.set(qn("w:ascii"), "Times New Roman")
        rFonts.set(qn("w:hAnsi"), "Times New Roman")
        rFonts.set(qn("w:eastAsia"), "宋体")
    rPr.append(rFonts)
    if bold:
        rPr.append(OxmlElement("w:b"))
    if italic:
        rPr.append(OxmlElement("w:i"))
    if color is not None:
        c_el = OxmlElement("w:color")
        c_el.set(qn("w:val"), str(color))
        rPr.append(c_el)
    if font_size:
        sz_val = str(int(round(font_size * 2)))
        sz = OxmlElement("w:sz")
        sz.set(qn("w:val"), sz_val)
        szCs = OxmlElement("w:szCs")
        szCs.set(qn("w:val"), sz_val)
        rPr.append(sz)
        rPr.append(szCs)
    return rPr


def append_tracked_run(
    p,
    tc_kind: str,
    chunk: str,
    tc_state: Dict,
    font_size: Optional[float],
    bold: bool,
    italic: bool,
    color,
    code: bool,
):
    """Appends genuine Word OOXML <w:ins> or <w:del> revision markup directly to paragraph XML."""
    tc_state["rev_id"] += 1
    tag = "w:ins" if tc_kind == "ins" else "w:del"
    wrapper = OxmlElement(tag)
    wrapper.set(qn("w:id"), str(tc_state["rev_id"]))
    wrapper.set(qn("w:author"), tc_state["author"])
    wrapper.set(qn("w:date"), tc_state["date"])

    r = OxmlElement("w:r")
    r.append(_build_ooxml_rPr(font_size, bold, italic, color, code))
    text_el = OxmlElement("w:t" if tc_kind == "ins" else "w:delText")
    text_el.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    text_el.text = chunk
    r.append(text_el)
    wrapper.append(r)
    p._p.append(wrapper)
    return wrapper


# Word-boundary-safe underscore italic so loss_fn_v2 isn't mangled; includes inline math, Pandoc citations, footnotes
INLINE_TOKEN_RE = re.compile(
    r"(\*\*\*[^*\n]+?\*\*\*|\*\*[^*\n]+?\*\*|(?<!\w)__[^_\n]+?__(?!\w)|(?<!\*)\*(?!\*)[^*\n]+?(?<!\*)\*(?!\*)|(?<!\w)_[^_\n]+?_(?!\w)|`[^`\n]+`|(?<!\\)\$(?!\s)[^$\n]+?(?<!\s)\$(?!\d)|\\\([^\n]+?\\\)|\[(?:@[A-Za-z0-9_.:-]+(?:\s*;\s*)?)+\]|\[\^[^\]]+\]|\[([^\]]+)\]\(([^)]+)\))"
)
TC_SENTINEL_RE = re.compile(r"\uE010(DEL|INS)\uE011([\s\S]*?)\uE012")


def format_citation_text(raw_cite: str, bibliography: Dict) -> str:
    inner = raw_cite[1:-1]
    keys = [k.strip().lstrip("@") for k in inner.split(";") if k.strip()]
    formatted = []
    for k in keys:
        entry = bibliography.get(k)
        if entry:
            short = entry.get("shortAuthor") or k
            year = entry.get("year") or ""
            formatted.append(f"{short}, {year}" if year else short)
        else:
            formatted.append(k)
    return "(" + "; ".join(formatted) + ")"


def parse_inline_segments(text: str, bibliography: Dict) -> List[Tuple[str, Dict]]:
    # First split out Track Changes sentinels so native Word <w:ins>/<w:del> preserve nested formatting
    if "\uE010" in text:
        out: List[Tuple[str, Dict]] = []
        pos = 0
        for m in TC_SENTINEL_RE.finditer(text):
            if m.start() > pos:
                out.extend(parse_inline_segments(text[pos : m.start()], bibliography))
            tc_kind = "del" if m.group(1) == "DEL" else "ins"
            inner_segs = parse_inline_segments(m.group(2), bibliography)
            for s_txt, s_style in inner_segs:
                merged = dict(s_style)
                merged["tc"] = tc_kind
                out.append((s_txt, merged))
            pos = m.end()
        if pos < len(text):
            out.extend(parse_inline_segments(text[pos:], bibliography))
        return out or [("", {})]

    segments: List[Tuple[str, Dict]] = []
    pos = 0
    for m in INLINE_TOKEN_RE.finditer(text):
        if m.start() > pos:
            segments.append((text[pos : m.start()], {}))
        tok = m.group(0)
        if tok.startswith("***") and tok.endswith("***"):
            segments.append((tok[3:-3], {"bold": True, "italic": True}))
        elif (tok.startswith("**") and tok.endswith("**")) or (tok.startswith("__") and tok.endswith("__")):
            segments.append((tok[2:-2], {"bold": True}))
        elif (tok.startswith("*") and tok.endswith("*")) or (tok.startswith("_") and tok.endswith("_")):
            segments.append((tok[1:-1], {"italic": True}))
        elif tok.startswith("`"):
            segments.append((tok[1:-1], {"code": True}))
        elif tok.startswith("$") or tok.startswith("\\("):
            inner = tok[1:-1] if tok.startswith("$") else tok[2:-2]
            if tok.startswith("$") and re.match(r"^\d+(?:[.,]\d+)?$", inner.strip()):
                segments.append((tok, {}))
            else:
                segments.append((inner, {"italic": True, "color": RGBColor(0x1E, 0x3A, 0x8A)}))
        elif tok.startswith("[@"):
            segments.append((format_citation_text(tok, bibliography), {"color": RGBColor(0x1D, 0x4E, 0xD8)}))
        elif tok.startswith("[^"):
            fn_id = tok[2:-1].strip()
            segments.append((f"[{fn_id}]", {"color": RGBColor(0x47, 0x55, 0x69)}))
        elif tok.startswith("[") and m.group(2) is not None:
            segments.append((m.group(2), {"color": RGBColor(0x1D, 0x4E, 0xD8)}))
        else:
            segments.append((tok, {}))
        pos = m.end()
    if pos < len(text):
        segments.append((text[pos:], {}))
    return segments or [(text, {})]


def strip_md_syntax(q: str) -> str:
    s = re.sub(r"\*{1,3}|`|(?<!\w)_{1,2}(?!\w)", "", q)
    return re.sub(r"\s+", " ", s).strip()


def describe_image_region_zh(anchor: Dict) -> str:
    kind = anchor.get("kind", "rect")
    x = float(anchor.get("x", 0.0))
    y = float(anchor.get("y", 0.0))
    w = float(anchor.get("w", 0.0))
    h = float(anchor.get("h", 0.0))
    if kind == "rect" and w <= 0.001 and h <= 0.001:
        return "整图"
    cx = x if kind == "point" else x + w / 2.0
    cy = y if kind == "point" else y + h / 2.0
    col = 0 if cx < 0.33 else (2 if cx > 0.67 else 1)
    row = 0 if cy < 0.33 else (2 if cy > 0.67 else 1)
    grid = [
        ["左上区域", "中上区域", "右上区域"],
        ["左侧区域", "中央区域", "右侧区域"],
        ["左下区域", "中下区域", "右下区域"],
    ]
    label = grid[row][col]
    if kind == "point":
        return f"{label} ({x * 100:.0f}%, {y * 100:.0f}%)"
    return f"{label} (x={x * 100:.0f}%, y={y * 100:.0f}%, {w * 100:.0f}%×{h * 100:.0f}%)"


def norm_img_ref(src: str) -> str:
    s = (src or "").strip().strip("<>").replace("\\", "/")
    s = s.split("?")[0].split("#")[0]
    while s.startswith("./"):
        s = s[2:]
    return s.lower()


def format_comment_body(c: Dict) -> str:
    cat = CATEGORY_LABELS.get(c.get("category", "revision"), c.get("category", "批注"))
    status = "已解决" if c.get("status") == "resolved" else "待处理"
    anchor = c.get("imageAnchor")
    prefix = f"[图片标注 · {describe_image_region_zh(anchor)}] " if isinstance(anchor, dict) and anchor.get("src") else ""
    lines = [f"{prefix}[{cat} · {status}] {c.get('body', '').strip()}"]
    for rep in c.get("replies") or []:
        author = rep.get("author") or "Reply"
        lines.append(f"↳ {author}: {rep.get('body', '').strip()}")
    return "\n".join(lines)


def add_paragraph_with_comments(
    doc: docx.Document,
    p,
    raw_text: str,
    pending_comments: List[Dict],
    attached_ids: set,
    bibliography: Dict,
    base_size: float = 11.0,
    force_bold: bool = False,
    tc_state: Optional[Dict] = None,
):
    segments = parse_inline_segments(raw_text, bibliography)
    # Match comments against non-deleted visible text so anchors still hit cleanly even when Track Changes are enabled!
    plain_text = "".join(seg[0] for seg in segments if seg[1].get("tc") != "del")

    matches: List[Tuple[int, int, Dict]] = []
    for c in pending_comments:
        if c["id"] in attached_ids:
            continue
        q = (c.get("quote") or "").strip()
        if not q:
            continue
        candidates = [q]
        stripped_q = strip_md_syntax(q)
        if stripped_q and stripped_q not in candidates:
            candidates.append(stripped_q)
        norm_q = re.sub(r"\s+", " ", q)
        if norm_q not in candidates:
            candidates.append(norm_q)
        for cand in candidates:
            idx = plain_text.find(cand)
            if idx != -1:
                matches.append((idx, idx + len(cand), c))
                break

    # Emit runs while keeping comment-boundary slicing aligned to non-deleted text offsets
    comment_boundaries = set()
    for s, e, _ in matches:
        comment_boundaries.add(s)
        comment_boundaries.add(e)

    run_spans: List[Tuple[int, int, object]] = []
    vis_cursor = 0

    for text, st in segments:
        if not text:
            continue
        tc_kind = st.get("tc")
        if tc_kind == "del":
            if tc_state is not None:
                append_tracked_run(
                    p,
                    "del",
                    text,
                    tc_state,
                    font_size=base_size,
                    bold=force_bold or st.get("bold", False),
                    italic=st.get("italic", False),
                    color=st.get("color"),
                    code=st.get("code", False),
                )
            continue

        seg_start = vis_cursor
        seg_end = vis_cursor + len(text)
        cuts = sorted({seg_start, seg_end} | {b for b in comment_boundaries if seg_start < b < seg_end})
        for ci in range(len(cuts) - 1):
            cs, ce = cuts[ci], cuts[ci + 1]
            chunk = text[cs - seg_start : ce - seg_start]
            if not chunk:
                continue
            if tc_kind == "ins" and tc_state is not None:
                append_tracked_run(
                    p,
                    "ins",
                    chunk,
                    tc_state,
                    font_size=base_size,
                    bold=force_bold or st.get("bold", False),
                    italic=st.get("italic", False),
                    color=st.get("color"),
                    code=st.get("code", False),
                )
            else:
                run = p.add_run(chunk)
                apply_run_font(
                    run,
                    font_size=base_size,
                    bold=force_bold or st.get("bold", False),
                    italic=st.get("italic", False),
                    color=st.get("color"),
                    code=st.get("code", False),
                )
                run_spans.append((cs, ce, run))
        vis_cursor = seg_end

    for s, e, c in matches:
        target_runs = [r for rs, re_, r in run_spans if rs >= s and re_ <= e]
        if not target_runs and run_spans:
            # Quote lies entirely inside a tracked insertion (<w:ins>); anchor to the nearest normal run in this paragraph
            nearest = min(run_spans, key=lambda item: min(abs(item[1] - s), abs(item[0] - e)))
            target_runs = [nearest[2]]
        if target_runs and hasattr(doc, "add_comment"):
            author = c.get("author") or "Reviewer"
            initials = "".join(w[0].upper() for w in author.split()[:2]) or "R"
            doc.add_comment(target_runs, text=format_comment_body(c), author=author, initials=initials)
            attached_ids.add(c["id"])


def add_three_line_table(
    doc: docx.Document,
    table_lines: List[str],
    pending_comments: List[Dict],
    attached_ids: set,
    bibliography: Dict,
    tc_state: Optional[Dict] = None,
):
    rows = []
    for idx, line in enumerate(table_lines):
        cells = [c.strip() for c in line.strip().strip("|").split("|")]
        if idx == 1 and all(re.match(r"^:?-{2,}:?$", c) for c in cells if c):
            continue
        rows.append(cells)
    if not rows:
        return
    num_cols = max(len(r) for r in rows)
    table = doc.add_table(rows=len(rows), cols=num_cols)
    table.alignment = WD_TABLE_ALIGNMENT.CENTER

    no_border = {"val": "none"}
    thick_line = {"val": "single", "sz": "12", "space": "0", "color": "1F2937"}
    thin_line = {"val": "single", "sz": "6", "space": "0", "color": "4B5563"}

    for r_idx, row_vals in enumerate(rows):
        for c_idx in range(num_cols):
            cell = table.cell(r_idx, c_idx)
            val = row_vals[c_idx] if c_idx < len(row_vals) else ""
            p = cell.paragraphs[0]
            p.paragraph_format.space_before = Pt(3)
            p.paragraph_format.space_after = Pt(3)
            add_paragraph_with_comments(
                doc,
                p,
                val,
                pending_comments,
                attached_ids,
                bibliography,
                base_size=10.0,
                force_bold=(r_idx == 0),
                tc_state=tc_state,
            )
            borders = {"left": no_border, "right": no_border, "top": no_border, "bottom": no_border}
            if r_idx == 0:
                borders["top"] = thick_line
                borders["bottom"] = thin_line
            if r_idx == len(rows) - 1:
                borders["bottom"] = thick_line
            set_cell_border(cell, **borders)


def _is_within_roots(candidate: str, roots: List[str]) -> bool:
    if re.match(r"^(\\\\|//)", candidate):
        return False
    real_cand = os.path.realpath(candidate)
    for root in roots:
        if not root:
            continue
        real_root = os.path.realpath(root)
        try:
            if os.path.commonpath([real_cand, real_root]) == real_root:
                return True
        except ValueError:
            continue
    return False


def strip_track_sentinels_to_final(text: str) -> str:
    """Strip PUA Track Changes sentinels from code/display-math blocks, keeping final accepted text cleanly."""
    if "\uE010" not in text and "\uE012" not in text:
        return text
    out = re.sub(r"\uE010DEL\uE011[\s\S]*?\uE012", "", text)
    out = re.sub(r"\uE010INS\uE011([\s\S]*?)\uE012", r"\1", out)
    return out.replace("\uE010", "").replace("\uE011", "").replace("\uE012", "")


def resolve_safe_docx_image_checked(raw_src: str, md_dir: str, ws_dir: str) -> Tuple[Optional[str], Optional[str]]:
    """Returns (abs_path, warning_reason). Never silently drops .svg/.webp figures!"""
    cleaned = raw_src.strip().strip("<>").strip("\"'").split("#")[0].split("?")[0].strip()
    if not cleaned or re.match(r"^(https?:|data:|blob:|\\\\|//)", cleaned, re.IGNORECASE):
        return None, None
    decoded = unquote(cleaned)
    if re.match(r"^file:///", decoded, re.IGNORECASE):
        decoded = re.sub(r"^file:///", "", decoded, flags=re.IGNORECASE)
    elif re.match(r"^file://", decoded, re.IGNORECASE):
        return None, None
    if re.match(r"^(\\\\|//)", decoded):
        return None, None

    allowed_roots = [md_dir]
    if ws_dir and os.path.isdir(ws_dir):
        allowed_roots.append(ws_dir)

    candidates = []
    if os.path.isabs(decoded):
        candidates.append(os.path.normpath(decoded))
    else:
        candidates.append(os.path.normpath(os.path.join(md_dir, decoded)))
        if ws_dir != md_dir:
            candidates.append(os.path.normpath(os.path.join(ws_dir, decoded)))
        for sub in ("assets", "images", "figures", "figs", "img", "media", "attachments"):
            candidates.append(os.path.normpath(os.path.join(md_dir, sub, decoded)))
            if ws_dir != md_dir:
                candidates.append(os.path.normpath(os.path.join(ws_dir, sub, decoded)))

    valid_exts = (".png", ".jpg", ".jpeg", ".bmp", ".gif")
    unsupported_exts = (".svg", ".webp", ".pdf", ".eps")
    for cand in candidates:
        if os.path.isfile(cand) and _is_within_roots(cand, allowed_roots):
            ext = os.path.splitext(cand)[1].lower()
            if ext in valid_exts:
                return cand, None
            if ext in unsupported_exts:
                return None, f"{ext} format is not supported by python-docx (convert to PNG/JPG to embed)"
    return None, None


def image_refs_match_safe(a: str, b: str) -> bool:
    na = norm_img_ref(a)
    nb = norm_img_ref(b)
    if not na or not nb:
        return False
    if na == nb:
        return True
    # Only fall back to basename when at least one side is a bare filename (e.g. Obsidian ![[fig.png]])
    if "/" not in na or "/" not in nb:
        ba = os.path.basename(na)
        bb = os.path.basename(nb)
        return bool(ba and ba == bb)
    return False


def export_docx(payload: Dict) -> Dict:
    content = re.sub(r"\r\n?", "\n", payload.get("content") or "")
    frontmatter = payload.get("frontmatter") or {}
    bibliography = payload.get("bibliography") or {}
    include_comments = bool(payload.get("includeComments", True))
    include_resolved = bool(payload.get("includeResolved", False))
    comments = payload.get("comments") or []
    active_comments = (
        [c for c in comments if include_resolved or c.get("status") != "resolved"]
        if include_comments
        else []
    )

    content_body = re.sub(r"^---\n[\s\S]*?\n---\n?", "", content, count=1)

    # Track cited BibTeX keys in order of appearance for References section
    cited_keys: List[str] = []
    for cm in re.finditer(r"\[((?:@[A-Za-z0-9_.:-]+(?:\s*;\s*)?)+)\]", content_body):
        for raw_k in cm.group(1).split(";"):
            k = raw_k.strip().lstrip("@")
            if k and k in bibliography and k not in cited_keys:
                cited_keys.append(k)

    # Extract footnotes for clean appendix
    footnotes: List[Tuple[str, str]] = []
    def _collect_fn(m):
        footnotes.append((m.group(1).strip(), m.group(2).strip()))
        return ""
    content_body = re.sub(r"^\[\^([^\]]+)\]:\s*(.+)$", _collect_fn, content_body, flags=re.MULTILINE)

    doc = docx.Document()
    for section in doc.sections:
        section.top_margin = Inches(1.0)
        section.bottom_margin = Inches(1.0)
        section.left_margin = Inches(1.1)
        section.right_margin = Inches(1.1)

    normal_style = doc.styles["Normal"]
    normal_style.font.name = "Times New Roman"
    normal_style.font.size = Pt(11)
    normal_style.paragraph_format.line_spacing = 1.35
    normal_style.paragraph_format.space_after = Pt(6)

    attached_ids = set()
    tc_state = (
        {
            "rev_id": 0,
            "author": payload.get("trackAuthor") or "MarkReview",
            "date": payload.get("trackDateIso") or "2026-01-01T00:00:00Z",
        }
        if payload.get("includeTrackChanges")
        else None
    )

    if frontmatter.get("title"):
        tp = doc.add_paragraph()
        tp.alignment = WD_ALIGN_PARAGRAPH.CENTER
        tp.paragraph_format.space_after = Pt(8)
        tr = tp.add_run(frontmatter["title"])
        apply_run_font(tr, font_size=18, bold=True)
    if frontmatter.get("author"):
        ap = doc.add_paragraph()
        ap.alignment = WD_ALIGN_PARAGRAPH.CENTER
        ap.paragraph_format.space_after = Pt(4)
        ar = ap.add_run(frontmatter["author"])
        apply_run_font(ar, font_size=11.5)
    if frontmatter.get("date"):
        dp = doc.add_paragraph()
        dp.alignment = WD_ALIGN_PARAGRAPH.CENTER
        dp.paragraph_format.space_after = Pt(10)
        dr = dp.add_run(frontmatter["date"])
        apply_run_font(dr, font_size=10, color=RGBColor(0x64, 0x74, 0x8B))
    if frontmatter.get("abstract"):
        abp = doc.add_paragraph()
        abp.paragraph_format.left_indent = Inches(0.35)
        abp.paragraph_format.right_indent = Inches(0.35)
        abr_lbl = abp.add_run("Abstract: ")
        apply_run_font(abr_lbl, font_size=10.5, bold=True)
        add_paragraph_with_comments(doc, abp, frontmatter["abstract"], active_comments, attached_ids, bibliography, base_size=10.5, tc_state=tc_state)
    if frontmatter.get("keywords"):
        kwp = doc.add_paragraph()
        kwp.paragraph_format.left_indent = Inches(0.35)
        kwp.paragraph_format.right_indent = Inches(0.35)
        kwr_lbl = kwp.add_run("Keywords: ")
        apply_run_font(kwr_lbl, font_size=10, bold=True)
        kwr_txt = kwp.add_run(frontmatter["keywords"])
        apply_run_font(kwr_txt, font_size=10, italic=True)

    md_dir = os.path.dirname(os.path.abspath(payload.get("mdPath") or ""))
    ws_dir = os.path.abspath(payload.get("workspaceRoot") or md_dir)
    lines = content_body.split("\n")
    i = 0
    n = len(lines)

    while i < n:
        line = lines[i]
        stripped = line.strip()

        if not stripped:
            i += 1
            continue

        # Fenced code block
        if stripped.startswith("```") or stripped.startswith("~~~"):
            fence = stripped[:3]
            code_lines = []
            i += 1
            while i < n and not lines[i].strip().startswith(fence):
                code_lines.append(lines[i])
                i += 1
            i += 1
            cp = doc.add_paragraph()
            cp.paragraph_format.left_indent = Inches(0.25)
            cr = cp.add_run(strip_track_sentinels_to_final("\n".join(code_lines)))
            apply_run_font(cr, font_size=9.5, code=True)
            continue

        # Display math $$...$$, \[...\], or \begin{equation|align|gather}*
        env_m = re.match(r"^\\begin\{(equation\*?|align\*?|gather\*?|multline\*?|eqnarray\*?)\}", stripped)
        if stripped.startswith("$$") or stripped.startswith("\\[") or env_m:
            math_lines = []
            if stripped.startswith("$$"):
                if stripped.endswith("$$") and len(stripped) > 4:
                    math_lines.append(stripped[2:-2].strip())
                    i += 1
                else:
                    if len(stripped) > 2:
                        math_lines.append(stripped[2:])
                    i += 1
                    while i < n and not lines[i].strip().endswith("$$"):
                        math_lines.append(lines[i])
                        i += 1
                    if i < n:
                        tail = lines[i].strip()[:-2]
                        if tail:
                            math_lines.append(tail)
                        i += 1
            elif stripped.startswith("\\["):
                if stripped.endswith("\\]") and len(stripped) > 4:
                    math_lines.append(stripped[2:-2].strip())
                    i += 1
                else:
                    if len(stripped) > 2:
                        math_lines.append(stripped[2:])
                    i += 1
                    while i < n and not lines[i].strip().endswith("\\]"):
                        math_lines.append(lines[i])
                        i += 1
                    if i < n:
                        tail = lines[i].strip()[:-2]
                        if tail:
                            math_lines.append(tail)
                        i += 1
            else:
                end_tag = f"\\end{{{env_m.group(1)}}}"
                math_lines.append(lines[i])
                if end_tag not in stripped:
                    i += 1
                    while i < n:
                        math_lines.append(lines[i])
                        if end_tag in lines[i]:
                            break
                        i += 1
                i += 1
            mp = doc.add_paragraph()
            mp.alignment = WD_ALIGN_PARAGRAPH.CENTER
            mr = mp.add_run(strip_track_sentinels_to_final(" ".join(m.strip() for m in math_lines)))
            apply_run_font(mr, font_size=10.5, italic=True, color=RGBColor(0x1E, 0x3A, 0x8A))
            continue

        # Headings
        hm = re.match(r"^(#{1,6})\s+(.+?)\s*#*$", stripped)
        if hm:
            level = min(len(hm.group(1)), 4)
            hp = doc.add_heading(level=level)
            add_paragraph_with_comments(
                doc,
                hp,
                hm.group(2),
                active_comments,
                attached_ids,
                bibliography,
                base_size={1: 16, 2: 14, 3: 12.5, 4: 11.5}[level],
                tc_state=tc_state,
            )
            i += 1
            continue

        if re.match(r"^([-*_])\1{2,}$", stripped):
            i += 1
            continue

        # GFM Table
        if "|" in stripped and i + 1 < n and re.match(r"^\|?[\s:|-]+\|?$", lines[i + 1].strip()) and "-" in lines[i + 1]:
            table_lines = [stripped]
            i += 1
            while i < n and "|" in lines[i] and lines[i].strip():
                table_lines.append(lines[i].strip())
                i += 1
            add_three_line_table(doc, table_lines, active_comments, attached_ids, bibliography, tc_state=tc_state)
            continue

        # Blockquote
        if stripped.startswith(">"):
            q_lines = []
            while i < n and lines[i].strip().startswith(">"):
                q_lines.append(re.sub(r"^>\s?", "", lines[i].strip()))
                i += 1
            qp = doc.add_paragraph()
            qp.paragraph_format.left_indent = Inches(0.35)
            add_paragraph_with_comments(doc, qp, " ".join(q_lines), active_comments, attached_ids, bibliography, base_size=10.5, tc_state=tc_state)
            continue

        # Bullet list
        bm = re.match(r"^[-*+]\s+(.*)$", stripped)
        if bm:
            lp = doc.add_paragraph(style="List Bullet")
            add_paragraph_with_comments(doc, lp, bm.group(1), active_comments, attached_ids, bibliography, tc_state=tc_state)
            i += 1
            continue

        # Numbered list
        nm = re.match(r"^\d+\.\s+(.*)$", stripped)
        if nm:
            lp = doc.add_paragraph(style="List Number")
            add_paragraph_with_comments(doc, lp, nm.group(1), active_comments, attached_ids, bibliography, tc_state=tc_state)
            i += 1
            continue

        # Image (supports Markdown ![alt](<path with spaces>), Obsidian ![[file.png|...]], and standalone <img>)
        fig_alt, fig_src = "", ""
        im = re.match(r"^!\[([^\]]*)\]\((?:<([^>\n]+)>|([^\n)]+?))(?:\s+[\"'][^\"']*[\"'])?\)(?:\{[^}]*\})?$", stripped)
        if im:
            fig_alt, fig_src = im.group(1), (im.group(2) or im.group(3) or "").strip()
        else:
            wm = re.match(r"^!\[\[([^\]|\n]+?)(?:\|([^\]]*))?\]\]$", stripped)
            if wm:
                fig_src = wm.group(1).strip()
                extra = (wm.group(2) or "").strip()
                fig_alt = extra if (extra and not re.match(r"^\d+(?:px|%)?$", extra, re.IGNORECASE)) else ""
            else:
                hm_img = re.match(r"^(?:<(?:p|div|center)[^>]*>\s*)?<img\b([^>]*)\bsrc\s*=\s*[\"']([^\"']+)[\"']([^>]*)\/?>(?:\s*</(?:p|div|center)>)?$", stripped, re.IGNORECASE)
                if hm_img:
                    fig_src = hm_img.group(2).strip()
                    alt_m = re.search(r"\balt\s*=\s*[\"']([^\"']*)[\"']", f"{hm_img.group(1)} {hm_img.group(3)}", re.IGNORECASE)
                    fig_alt = alt_m.group(1) if alt_m else ""

        if fig_src:
            img_abs, img_warn = resolve_safe_docx_image_checked(fig_src, md_dir, ws_dir)
            anchor_run = None
            if img_abs:
                ip = doc.add_paragraph()
                ip.alignment = WD_ALIGN_PARAGRAPH.CENTER
                ir = ip.add_run()
                ir.add_picture(img_abs, width=Inches(5.2))
                anchor_run = ir
            elif img_warn:
                wp = doc.add_paragraph()
                wp.alignment = WD_ALIGN_PARAGRAPH.CENTER
                wr = wp.add_run(f"[Figure not embedded: {fig_src} — {img_warn}]")
                apply_run_font(wr, font_size=9.5, italic=True, color=RGBColor(0xB4, 0x53, 0x09))
                anchor_run = wr
            if fig_alt:
                cap = doc.add_paragraph()
                cap.alignment = WD_ALIGN_PARAGRAPH.CENTER
                cr = cap.add_run(fig_alt)
                apply_run_font(cr, font_size=9.5, italic=True, color=RGBColor(0x47, 0x55, 0x69))
                anchor_run = cr
            # Attach any figure-region review comments matching this image src directly to the caption or image run!
            if anchor_run is not None and hasattr(doc, "add_comment"):
                for c in active_comments:
                    if c["id"] in attached_ids:
                        continue
                    ia = c.get("imageAnchor")
                    if not isinstance(ia, dict) or not ia.get("src"):
                        continue
                    if image_refs_match_safe(ia["src"], fig_src):
                        author = c.get("author") or "Reviewer"
                        initials = "".join(w[0].upper() for w in author.split()[:2]) or "R"
                        doc.add_comment([anchor_run], text=format_comment_body(c), author=author, initials=initials)
                        attached_ids.add(c["id"])
            i += 1
            continue

        # Regular paragraph
        para_lines = [stripped]
        i += 1
        while i < n:
            nxt = lines[i].strip()
            if (
                not nxt
                or nxt.startswith("#")
                or nxt.startswith("```")
                or nxt.startswith("~~~")
                or nxt.startswith("$$")
                or nxt.startswith("\\[")
                or nxt.startswith("\\begin{")
                or nxt.startswith(">")
                or re.match(r"^[-*+]\s+", nxt)
                or re.match(r"^\d+\.\s+", nxt)
                or re.match(r"^!\[", nxt)
                or ("|" in nxt and i + 1 < n and "-" in lines[i + 1] and "|" in lines[i + 1])
            ):
                break
            para_lines.append(nxt)
            i += 1
        p = doc.add_paragraph()
        add_paragraph_with_comments(doc, p, " ".join(para_lines), active_comments, attached_ids, bibliography, tc_state=tc_state)

    if cited_keys:
        doc.add_heading("参考文献 / References", level=2)
        for idx_ref, k in enumerate(cited_keys, 1):
            e = bibliography.get(k) or {}
            parts = [p for p in [e.get("author"), f"({e['year']})" if e.get("year") else "", e.get("title"), e.get("venue")] if p]
            rp = doc.add_paragraph()
            rp.paragraph_format.left_indent = Inches(0.25)
            rp.paragraph_format.first_line_indent = Inches(-0.25)
            rr = rp.add_run(f"[{idx_ref}] " + ". ".join(parts))
            apply_run_font(rr, font_size=9.5)

    if footnotes:
        doc.add_heading("注释 / Footnotes", level=2)
        for fn_id, fn_text in footnotes:
            fp = doc.add_paragraph()
            r1 = fp.add_run(f"[{fn_id}] ")
            apply_run_font(r1, font_size=9.5, bold=True)
            r2 = fp.add_run(fn_text)
            apply_run_font(r2, font_size=9.5)

    unattached = [c for c in active_comments if c["id"] not in attached_ids]
    if unattached:
        doc.add_heading("附：未直接定位到正文的审阅批注", level=2)
        for c in unattached:
            up = doc.add_paragraph()
            q = (c.get("quote") or "(通用批注)").strip()
            r1 = up.add_run(f"原锚点文本：{q}")
            apply_run_font(r1, font_size=10, bold=True)
            if hasattr(doc, "add_comment"):
                author = c.get("author") or "Reviewer"
                initials = "".join(w[0].upper() for w in author.split()[:2]) or "R"
                doc.add_comment(r1, text=format_comment_body(c), author=author, initials=initials)
            else:
                r2 = up.add_run("\n" + format_comment_body(c))
                apply_run_font(r2, font_size=10)

    output_path = os.path.abspath(payload["outputPath"])
    os.makedirs(os.path.dirname(output_path), exist_ok=True)
    doc.save(output_path)
    return {
        "outputPath": output_path,
        "totalComments": len(active_comments),
        "anchoredComments": len(attached_ids),
        "appendixComments": len(unattached),
    }


def main():
    raw = sys.stdin.buffer.read().decode("utf-8")
    payload = json.loads(raw)
    result = export_docx(payload)
    sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
    sys.stdout.buffer.flush()


if __name__ == "__main__":
    main()
