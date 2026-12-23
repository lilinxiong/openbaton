import { useEffect, useRef } from "preact/hooks";
import { TraceViewer, type TraceViewerProps } from "./TraceViewer.js";


export interface TraceModalProps extends Omit<TraceViewerProps, "initialTraceId" | "showSessions" | "headerAction"> {
  traceId: string;
  onClose: () => void;
}

export function TraceModal({ traceId, onClose, token, lang, t }: TraceModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => {
      if (dialog?.open) dialog.close();
    };
  }, []);
  function close() {
    dialogRef.current?.close();
    onClose();
  }
  return (
    <dialog class="trace-modal" data-trace-modal ref={dialogRef} aria-label={t("traceDetails")}
      onMouseDown={e => e.stopPropagation()}
      onKeyDown={e => e.stopPropagation()}
      onCancel={e => { e.preventDefault(); close(); }}
      onClick={e => {
        if (e.target === e.currentTarget) close();
      }}>
      <div class="trace-modal-content">
        <TraceViewer key={traceId} token={token} lang={lang} t={t} initialTraceId={traceId} showSessions={false}
          headerAction={<button type="button" class="btn btn-sm" autoFocus onClick={close}>{t("dismiss")}</button>} />
      </div>
    </dialog>
  );
}
