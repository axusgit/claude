// Pin a .docx to Word's own pagination before LibreOffice (Gotenberg) converts it.
//
// Why: our SOWs/MSAs push sections onto new pages with runs of empty "Enter"
// paragraphs rather than real page breaks. LibreOffice measures those blank lines
// slightly differently from Word, so headings drift up/down a page in the PDF even
// though the document is correct in Word.
//
// Word records where it broke every page when the file was last saved, as a
// <w:lastRenderedPageBreak/> marker in the first run on the new page. For each
// marker that sits at the very START of a body paragraph (i.e. the page broke
// before the paragraph, not mid-paragraph), we:
//   1. add <w:pageBreakBefore/> to that paragraph so LibreOffice breaks there too;
//   2. drop the empty padding paragraphs directly above it, which only existed to
//      fill the rest of the previous page and could otherwise overflow it in
//      LibreOffice and leave a near-blank page.
// Markers inside tables are left alone (row breaks flow naturally). A document
// with no markers (not last saved by Word) passes through unchanged.
import JSZip from "jszip";
const MARK = "<w:lastRenderedPageBreak/>";
// Top-level elements of a paragraph's content we consider "nothing there".
function isEmptyParagraph(p) {
    if (/<w:sectPr\b/.test(p))
        return false; // carries section properties
    const body = p.replace(/<w:pPr>[\s\S]*?<\/w:pPr>/, "");
    // Any run content other than run properties means it's not empty padding.
    return !/<w:(t|tab|br|cr|drawing|pict|object|fldChar|instrText|sym|footnoteReference|endnoteReference)\b/.test(body);
}
export function pinWordPageBreaks(xml) {
    // Split the body into tokens: paragraphs (<w:p ...>...</w:p> or <w:p/>) and
    // table open/close tags, tracking table depth so we only touch body paragraphs.
    const re = /<w:p\b(?:[^>]*\/>|[^>]*>[\s\S]*?<\/w:p>)|<w:tbl>|<\/w:tbl>/g;
    const toks = [];
    for (let m; (m = re.exec(xml));) {
        const t = m[0];
        toks.push({
            start: m.index,
            end: m.index + t.length,
            text: t,
            kind: t === "<w:tbl>" ? "tblOpen" : t === "</w:tbl>" ? "tblClose" : "p",
        });
    }
    let depth = 0;
    let pinned = 0;
    const replace = new Map(); // token index -> new text ("" = delete)
    for (let i = 0; i < toks.length; i++) {
        const tk = toks[i];
        if (tk.kind === "tblOpen") {
            depth++;
            continue;
        }
        if (tk.kind === "tblClose") {
            depth = Math.max(0, depth - 1);
            continue;
        }
        if (depth > 0)
            continue;
        const p = tk.text;
        const at = p.indexOf(MARK);
        if (at < 0)
            continue;
        // Only when nothing visible precedes the marker in this paragraph.
        const before = p.slice(0, at);
        if (/<w:(t|tab|br|cr|drawing|pict|object|sym)\b/.test(before))
            continue;
        if (/<w:pageBreakBefore\b/.test(p))
            continue;
        let np = p.replace(MARK, "");
        if (/<w:pPr>/.test(np)) {
            // pageBreakBefore goes after pStyle/keepNext/keepLines per schema order;
            // LibreOffice accepts it right after pStyle (or first) in practice.
            np = /<w:pPr><w:pStyle\b[^>]*\/>/.test(np)
                ? np.replace(/(<w:pPr><w:pStyle\b[^>]*\/>)/, "$1<w:pageBreakBefore/>")
                : np.replace("<w:pPr>", "<w:pPr><w:pageBreakBefore/>");
        }
        else {
            np = np.replace(/^(<w:p\b[^>]*>)/, "$1<w:pPr><w:pageBreakBefore/></w:pPr>");
        }
        replace.set(i, np);
        pinned++;
        // Remove empty body paragraphs immediately preceding (padding to page end),
        // but only when they are directly adjacent (nothing else in between).
        for (let j = i - 1; j >= 0; j--) {
            const pj = toks[j];
            if (pj.kind !== "p" || replace.has(j))
                break;
            const gap = xml.slice(pj.end, toks[j + 1].start);
            if (gap.trim() !== "" && !/^(\s*<w:bookmark(Start|End)\b[^>]*\/>\s*)+$/.test(gap))
                break;
            if (!isEmptyParagraph(pj.text))
                break;
            replace.set(j, "");
        }
    }
    if (!replace.size)
        return { xml, pinned: 0 };
    let out = "";
    let pos = 0;
    toks.forEach((tk, i) => {
        if (!replace.has(i))
            return;
        out += xml.slice(pos, tk.start) + replace.get(i);
        pos = tk.end;
    });
    out += xml.slice(pos);
    return { xml: out, pinned };
}
// Returns the rewritten .docx, or the original buffer if it isn't a readable docx
// or has nothing to pin.
export async function pinDocxPagination(buf) {
    try {
        const zip = await JSZip.loadAsync(buf);
        const f = zip.file("word/document.xml");
        if (!f)
            return buf;
        const { xml, pinned } = pinWordPageBreaks(await f.async("string"));
        if (!pinned)
            return buf;
        zip.file("word/document.xml", xml);
        return await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
    }
    catch {
        return buf;
    }
}
//# sourceMappingURL=docxpaginate.js.map