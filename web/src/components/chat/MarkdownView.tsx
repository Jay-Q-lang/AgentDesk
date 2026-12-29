import { memo, useMemo, useRef, useState } from "react";
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import { Marked } from "marked";
import { X } from "lucide-react";
import { copyText } from "../../api/client";

const MAX_AUTO_HIGHLIGHT_CHARS = 2_500;
const MAX_EXPLICIT_HIGHLIGHT_CHARS = 40_000;

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const markedInstance = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    code({ text, lang }) {
      const language = lang && hljs.getLanguage(lang) ? lang : "";
      let highlighted: string;
      if (language && text.length <= MAX_EXPLICIT_HIGHLIGHT_CHARS) {
        highlighted = hljs.highlight(text, { language }).value;
      } else if (!language && text.length <= MAX_AUTO_HIGHLIGHT_CHARS) {
        highlighted = hljs.highlightAuto(text).value;
      } else {
        highlighted = escapeHtml(text);
      }
      const safeLang = (lang || "code").replace(/[<>"'&]/g, "");
      const encoded = encodeURIComponent(text);
      return `<div class="hub-code-wrap my-2.5 overflow-hidden rounded-2xl border" style="border-color:var(--hub-border);background:var(--hub-code-bg);box-shadow:inset 0 1px 0 var(--hub-glass-highlight)">
        <div class="flex items-center justify-between border-b px-3 py-1.5 text-[11px]" style="border-color:var(--hub-border-subtle);background:var(--hub-code-header);color:var(--hub-text-secondary)">
          <span class="inline-flex items-center gap-2 font-mono font-medium"><span class="inline-flex gap-1 opacity-70"><span style="width:7px;height:7px;border-radius:999px;background:#ef4444;display:inline-block"></span><span style="width:7px;height:7px;border-radius:999px;background:#f59e0b;display:inline-block"></span><span style="width:7px;height:7px;border-radius:999px;background:#10b981;display:inline-block"></span></span>${safeLang}</span>
          <button type="button" data-copy-code="${encoded}" class="hub-copy-btn rounded-md px-2 py-0.5 text-[11px] font-medium hover:opacity-80" style="color:var(--hub-accent)">复制</button>
        </div>
        <pre class="overflow-x-auto p-3.5 text-[12.5px] leading-5"><code class="font-mono">${highlighted}</code></pre>
      </div>`;
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens);
      const safeHref = /^https?:\/\//i.test(href || "") || (href || "").startsWith("/api/") ? href : "#";
      const tAttr = title ? ` title="${title.replace(/"/g, "&quot;")}"` : "";
      return `<a href="${safeHref}"${tAttr} target="_blank" rel="noreferrer noopener">${text}</a>`;
    },
  },
});

export const MarkdownView = memo(function MarkdownView({ content }: { content: string }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);

  const html = useMemo(() => {
    const raw = markedInstance.parse(content || "") as string;
    return DOMPurify.sanitize(raw, {
      ADD_ATTR: ["target", "rel", "data-copy-code", "style"],
    });
  }, [content]);

  const handleClick = async (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as HTMLElement;
    const copyBtn = target.closest<HTMLButtonElement>("[data-copy-code]");
    if (copyBtn) {
      const code = decodeURIComponent(copyBtn.dataset.copyCode || "");
      const ok = await copyText(code);
      if (ok) {
        copyBtn.textContent = "已复制";
        window.setTimeout(() => {
          copyBtn.textContent = "复制";
        }, 1500);
      }
      return;
    }
    if (target.tagName === "IMG") {
      const img = target as HTMLImageElement;
      if (img.src) setLightboxSrc(img.src);
    }
  };

  return (
    <>
      <div
        ref={containerRef}
        onClick={(e) => void handleClick(e)}
        className="hub-md"
        dangerouslySetInnerHTML={{ __html: html }}
      />
      {lightboxSrc && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4 backdrop-blur-xs"
          onClick={() => setLightboxSrc(null)}
        >
          <button
            type="button"
            onClick={() => setLightboxSrc(null)}
            className="absolute right-4 top-4 rounded-full bg-white/15 p-2 text-white hover:bg-white/25"
          >
            <X size={20} />
          </button>
          <img
            src={lightboxSrc}
            alt="预览大图"
            className="max-h-[90vh] max-w-[92vw] rounded-xl object-contain shadow-2xl"
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </>
  );
});
