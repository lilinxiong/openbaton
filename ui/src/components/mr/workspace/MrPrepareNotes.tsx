/** @jsxImportSource preact */
import { useMemo, useRef } from "preact/hooks";
import type { MrSnapshot, TranslateFn } from "../../../types";
import { isPrepareMarkdownFilename, isPrepareSetupHeading, renderPrepareMarkdown, splitPrepareNote } from "./prepareNotesMarkdown";

interface MrPrepareNotesProps {
  notes: string[];
  snapshot: MrSnapshot;
  target: string;
  t: TranslateFn;
}

export function MrPrepareNotes({ notes, snapshot, target, t }: MrPrepareNotesProps) {
  const body = useRef<HTMLDivElement>(null);
  const rendered = useMemo(() => notes.map(note => {
    const readme = splitPrepareNote(note);
    if (!readme) return { note };
    return {
      note,
      readme,
      html: isPrepareMarkdownFilename(readme.filename)
        ? renderPrepareMarkdown(readme.markdown, snapshot, readme.filename)
        : undefined,
    };
  }), [notes, snapshot.canonicalUrl, snapshot.host, snapshot.platform, snapshot.projectPath, snapshot.head.sha]);

  return (
    <details class="notice mr-top-banner mr-prepare-notes" onToggle={event => {
      if (!event.currentTarget.open) return;
      requestAnimationFrame(() => {
        const region = body.current;
        if (!region || !region.parentElement?.hasAttribute("open")) return;
        const headings = region.querySelectorAll(".mr-prepare-markdown h1, .mr-prepare-markdown h2, .mr-prepare-markdown h3, .mr-prepare-markdown h4, .mr-prepare-markdown h5, .mr-prepare-markdown h6");
        const heading = Array.from(headings).find(node => isPrepareSetupHeading(node.textContent ?? ""));
        if (heading) {
          region.scrollTop += heading.getBoundingClientRect().top - region.getBoundingClientRect().top;
        }
      });
    }}>
      <summary>
        <strong>{t("mrPrepareReady")}</strong>
        <span class="mr-prepare-completed-target">{target}</span>
        <span>{t("mrPrepareRepoNotes")}</span>
      </summary>
      <div ref={body} class="mr-prepare-notes-body" tabIndex={0} role="region" aria-label={t("mrPrepareRepoNotes")}>
        {rendered.map(({ note, readme, html }, index) => readme ? (
          <section class="mr-prepare-readme" key={index}>
            <div class="mr-prepare-filename">{readme.filename}</div>
            {html === undefined ? (
              <div class="mr-prepare-plain-text">{readme.markdown}</div>
            ) : (
              <div class="mr-prepare-markdown" dangerouslySetInnerHTML={{ __html: html }} />
            )}
          </section>
        ) : <p class="mr-prepare-warning" key={index}>{note}</p>)}
      </div>
    </details>
  );
}
