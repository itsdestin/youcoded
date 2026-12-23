// Layer-3 viewer for a plugin's SKILL.md / command / agent file; main reads it from disk or
// GitHub.

import { useEffect, useState } from "react";
import { Scrim, OverlayPanel } from "../overlays/Overlay";
import MarkdownContent from "../MarkdownContent";
import { useEscClose } from "../../hooks/use-esc-close";
import { useScrollFade } from "../../hooks/useScrollFade";
import './FileViewerOverlay.css';
import { Callout, CloseButton, ErrorState, LoadingState } from "../ui";

export type FileViewerTarget = {
  pluginId: string;
  pluginName: string;
  kind: "skill" | "command" | "agent";
  name: string;
};

interface Props {
  target: FileViewerTarget;
  onClose(): void;
}

type LoadState =
  | { status: "loading" }
  | { status: "ok"; content: string; source: "local" | "remote" }
  | { status: "error"; error: string; retryable: boolean };

export default function FileViewerOverlay({ target, onClose }: Props) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  // Try again bumps it to re-run the load.
  const [attempt, setAttempt] = useState(0);

  // useEscClose puts this layer on the Escape / Android-back stack above its parent.
  useEscClose(true, onClose);

  useEffect(() => {
    let cancelled = false;
    const api = window.claude?.marketplace;
    if (!api?.readComponent) {
      setState({ status: "error", error: "Files can’t be viewed on this device.", retryable: false });
      return;
    }
    setState({ status: "loading" });
    api.readComponent({ pluginId: target.pluginId, kind: target.kind, name: target.name })
      .then((res: any) => {
        if (cancelled) return;
        if (res?.error) setState({ status: "error", error: res.error, retryable: true });
        else if (res?.content != null) setState({ status: "ok", content: res.content, source: res.source });
        else setState({ status: "error", error: "The file came back empty.", retryable: true });
      })
      .catch((err: any) => {
        if (cancelled) return;
        setState({ status: "error", error: String(err?.message || err), retryable: true });
      });
    return () => { cancelled = true; };
  }, [target.pluginId, target.kind, target.name, attempt]);

  const title = fileLabel(target);
  const scrollRef = useScrollFade<HTMLDivElement>();

  return (
    <>
      <Scrim layer={3} onClick={onClose} />
      {/* Full-bleed on phones; the detail popup stays mounted underneath. */}
      <OverlayPanel
        layer={3}
        className="fixed inset-2 sm:inset-12 md:inset-24 flex flex-col overflow-hidden"
      >
        <header data-file-viewer-header className="flex items-center justify-between gap-2 p-3 sm:p-4">
          <h2 className="text-base font-semibold text-fg truncate min-w-0">{title}</h2>
          <CloseButton onClick={onClose} label="Close file viewer" className="shrink-0" />
        </header>
        <div ref={scrollRef} data-file-viewer-scroll className="scroll-mask flex-1 overflow-y-auto p-3 sm:p-6">
          {state.status === "loading" && (
            <LoadingState what="file" />
          )}
          {state.status === "error" && (
            // "Not available on this platform" never changes on retry, so no button there.
            <div className="max-w-3xl mx-auto space-y-2">
              {state.retryable ? (
                <ErrorState message="Couldn't load this file." onRetry={() => setAttempt((n) => n + 1)} details={state.error} />
              ) : (
                <Callout tone="danger" details={state.error}>Couldn't load this file.</Callout>
              )}
            </div>
          )}
          {state.status === "ok" && (
            <article className="max-w-3xl mx-auto">
              <MarkdownContent content={state.content} />
              <p className="text-xs text-fg-muted mt-6 pt-4 border-t border-edge-dim">
                {state.source === "local" ? "From the copy installed on this computer" : "From the maker’s online copy"}
              </p>
            </article>
          )}
        </div>
      </OverlayPanel>
    </>
  );
}

function fileLabel(t: FileViewerTarget): string {
  if (t.kind === "skill") return `${t.name}/SKILL.md`;
  return `${t.name}.md`;
}
