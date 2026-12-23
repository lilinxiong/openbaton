import { TraceViewer, type TraceViewerProps } from "./TraceViewer.js";

export function TraceView(props: TraceViewerProps) {
  return (
    <div class="content-container">
      <TraceViewer {...props} />
    </div>
  );
}
