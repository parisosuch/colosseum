"use client";

import dynamic from "next/dynamic";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";

import { HtmlBlockFrame } from "@/components/html-block-frame";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import {
  type HtmlDraftAccess,
  htmlDraftAccessAction,
  openHtmlEditorAction,
  saveHtmlBlockAction,
} from "@/lib/colosseum/html-block-actions";
import { htmlSourceTooLarge, tailwindErrorMessage } from "@/lib/html-block";
import { cn } from "@/lib/utils";

const CodeEditor = dynamic(() => import("./code-editor"), {
  ssr: false,
  loading: () => <Skeleton role="status" aria-label="Loading editor" className="m-4 h-40" />,
});

// How long typing has to pause before the preview reloads.
const PREVIEW_DEBOUNCE_MS = 400;
// A draft token is asked for again this long before it expires.
const TOKEN_MARGIN_MS = 5 * 60 * 1000;

const TOO_LARGE_PREVIEW = "This HTML is over the 1 MB limit. Shorten it to update the preview.";
const TOO_LARGE_SAVE = "This HTML is over the 1 MB limit. Shorten it, then try again.";

export type HtmlEditorTarget =
  // An existing block: the editor loads its source and saves it in place.
  | { kind: "edit"; blockId: number; title: string }
  // A block not created yet: the editor hands its source back through `onDone`.
  | { kind: "new"; initial: string; doneLabel: string };

// The in-app HTML editor: CodeMirror on one side, the sandboxed preview on the
// other, full screen. Below `lg` the two panes share the screen and a toggle
// picks one. Loaded through next/dynamic by whoever opens it, so neither this
// nor CodeMirror is in a page's bundle until the editor is wanted.
//
// The preview never renders the draft on the app's origin: each pause in
// typing posts the source to /api/html/draft, which answers with the same
// document, sandbox CSP and Tailwind compile a saved block gets. Two frames
// take turns, so the old render stays up until the new one has loaded.
export default function HtmlEditorDialog({
  open,
  onOpenChange,
  target,
  onSaved,
  onDone,
  onDraft,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  target: HtmlEditorTarget;
  // After an edit is saved, with the server's time of the save.
  onSaved?: (savedAt: string) => void;
  // The primary action for a new block. Resolves false to keep the editor open.
  onDone?: (source: string) => Promise<boolean> | boolean;
  // A new block's source as the editor closes, so the draft isn't lost.
  onDraft?: (source: string) => void;
}) {
  const ids = useId();
  const hintId = `${ids}-hint`;
  const frameNames = [`${ids}-preview-a`, `${ids}-preview-b`];
  const blockId = target.kind === "edit" ? target.blockId : null;

  // The source as last saved (or as given, for a new block), and as typed.
  const [saved, setSaved] = useState<string | null>(target.kind === "new" ? target.initial : null);
  const [source, setSource] = useState<string | null>(saved);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [saving, setSaving] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  // Below lg, which pane is on screen.
  const [pane, setPane] = useState<"code" | "preview">("code");

  const draft = useRef<HtmlDraftAccess | null>(null);
  const form = useRef<HTMLFormElement>(null);
  const tokenInput = useRef<HTMLInputElement>(null);
  const htmlInput = useRef<HTMLInputElement>(null);
  // Which frame is on screen, and which one a post is loading into.
  const [shown, setShown] = useState(0);
  const loading = useRef<number | null>(null);
  const [updating, setUpdating] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  // Bumped to render the preview when nothing was typed (a new block's start).
  const [previewTick, setPreviewTick] = useState(0);

  const dirty = source !== null && source !== saved;

  // Load the block's source and a draft token, or just a token for a new block.
  useEffect(() => {
    let cancelled = false;
    setLoadError(null);
    const load =
      blockId != null
        ? openHtmlEditorAction(blockId).then((r) => {
            if (cancelled) return;
            if (!r.ok) return setLoadError(r.error);
            draft.current = r.value.draft;
            setSaved(r.value.source);
            setSource(r.value.source);
          })
        : htmlDraftAccessAction(null).then((r) => {
            if (cancelled) return;
            if (!r.ok) return setLoadError(r.error);
            draft.current = r.value;
            // A first render for the starting source.
            setPreviewTick((n) => n + 1);
          });
    load.catch((e) => {
      console.error(e);
      if (!cancelled) setLoadError("Couldn't open the editor. Please try again.");
    });
    return () => {
      cancelled = true;
    };
  }, [blockId, attempt]);

  const sourceRef = useRef(source);
  sourceRef.current = source;

  // Post the current source into the frame that isn't showing.
  const renderPreview = useCallback(async () => {
    const html = sourceRef.current;
    if (html == null || !draft.current) return;
    if (htmlSourceTooLarge(html)) {
      setPreviewError(TOO_LARGE_PREVIEW);
      return;
    }
    setPreviewError(null);
    if (draft.current.expiresAt - Date.now() < TOKEN_MARGIN_MS) {
      const r = await htmlDraftAccessAction(blockId).catch(() => null);
      if (!r?.ok) {
        setPreviewError(
          r?.error ?? "Couldn't update the preview. It tries again the next time you type.",
        );
        return;
      }
      draft.current = r.value;
    }
    const f = form.current;
    if (!f || !tokenInput.current || !htmlInput.current) return;
    const next = loading.current ?? 1 - shown;
    loading.current = next;
    setUpdating(true);
    f.action = draft.current.url;
    f.target = frameNames[next];
    tokenInput.current.value = draft.current.token;
    htmlInput.current.value = html;
    f.submit();
    // frameNames is derived from a stable id.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blockId, shown]);

  // Typing schedules a render; the first load of an existing block renders at once.
  const firstRender = useRef(true);
  useEffect(() => {
    if (source == null) return;
    if (firstRender.current) {
      firstRender.current = false;
      void renderPreview();
      return;
    }
    const t = setTimeout(() => void renderPreview(), PREVIEW_DEBOUNCE_MS);
    return () => clearTimeout(t);
    // renderPreview changes with `shown`, which must not reschedule a render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [source, previewTick]);

  const onFrameLoad = (index: number) => {
    // An empty frame's first about:blank load, or a post that a newer one
    // replaced, isn't a render to show.
    if (loading.current !== index) return;
    loading.current = null;
    setShown(index);
    setUpdating(false);
  };

  // Leaving the page with unsaved edits asks first, like closing the editor.
  useEffect(() => {
    if (!dirty || target.kind !== "edit") return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty, target.kind]);

  const close = () => {
    if (target.kind === "new" && source != null) onDraft?.(source);
    onOpenChange(false);
  };

  const requestClose = () => {
    if (target.kind === "edit" && dirty) setConfirmDiscard(true);
    else close();
  };

  const primary = async () => {
    if (source == null || saving) return;
    if (!source.trim()) {
      toast.error("Add some HTML first.");
      return;
    }
    if (htmlSourceTooLarge(source)) {
      toast.error(TOO_LARGE_SAVE);
      return;
    }
    if (target.kind === "new") {
      setSaving(true);
      try {
        if (await onDone?.(source)) onOpenChange(false);
      } finally {
        setSaving(false);
      }
      return;
    }
    if (!dirty) return;
    setSaving(true);
    try {
      const r = await saveHtmlBlockAction(target.blockId, source);
      if (!r.ok) {
        toast.error(r.error);
        return;
      }
      setSaved(source);
      onSaved?.(r.value.savedAt);
      if (r.value.tailwindError) {
        // Stays until dismissed: it carries the compiler's message to read.
        toast.warning(tailwindErrorMessage(r.value.tailwindError, "saved"), {
          duration: Infinity,
          closeButton: true,
        });
      } else {
        toast.success("Saved.");
      }
    } catch (e) {
      console.error(e);
      toast.error("Couldn't save. Please try again.");
    } finally {
      setSaving(false);
    }
  };

  const title = target.kind === "edit" ? target.title : "New HTML block";
  const primaryLabel = target.kind === "edit" ? "Save" : target.doneLabel;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) requestClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex h-dvh w-full max-w-none flex-col gap-0 rounded-none border-0 p-0 sm:max-w-none"
        // The editor focuses itself once its source loads. Until then focus
        // waits on the dialog, rather than on Cancel, where Enter would close it.
        onOpenAutoFocus={(e) => {
          e.preventDefault();
          (e.currentTarget as HTMLElement | null)?.focus();
        }}
      >
        <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2 pt-[max(0.5rem,env(safe-area-inset-top))]">
          <div className="min-w-0 flex-1">
            <DialogTitle className="break-words text-sm font-medium">
              {target.kind === "edit" ? `Edit ${title}` : title}
            </DialogTitle>
            <DialogDescription className="sr-only">
              HTML source and a live preview of it.
            </DialogDescription>
          </div>
          {/* Two panes don't fit side by side below lg, so this picks one. */}
          <div role="group" aria-label="Show" className="flex rounded-lg border p-0.5 lg:hidden">
            {(["code", "preview"] as const).map((p) => (
              <Button
                key={p}
                type="button"
                size="sm"
                variant={pane === p ? "secondary" : "ghost"}
                aria-pressed={pane === p}
                className="h-7"
                onClick={() => setPane(p)}
              >
                {p === "code" ? "Code" : "Preview"}
              </Button>
            ))}
          </div>
          <div className="flex items-center gap-2">
            <Button type="button" variant="ghost" size="sm" onClick={requestClose}>
              {/* A new block's draft is kept on close, so nothing is cancelled. */}
              {target.kind === "edit" && dirty ? "Cancel" : "Close"}
            </Button>
            <Button
              type="button"
              size="sm"
              disabled={source == null || saving || (target.kind === "edit" && !dirty)}
              onClick={() => void primary()}
            >
              {saving ? (target.kind === "edit" ? "Saving…" : "Adding…") : primaryLabel}
            </Button>
          </div>
        </header>

        {loadError ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
            <p className="text-sm text-muted-foreground">{loadError}</p>
            <Button variant="outline" size="sm" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </Button>
          </div>
        ) : (
          <div className="grid min-h-0 flex-1 lg:grid-cols-2">
            <section
              aria-label="Code"
              className={cn(
                "min-h-0 flex-col lg:flex lg:border-r",
                pane === "code" ? "flex" : "hidden",
              )}
            >
              <div className="min-h-0 flex-1">
                {source != null ? (
                  <CodeEditor
                    initial={source}
                    label="HTML source"
                    describedBy={hintId}
                    onChange={setSource}
                    onSave={() => void primary()}
                  />
                ) : (
                  <Skeleton role="status" aria-label="Loading source" className="m-4 h-40" />
                )}
              </div>
              <p id={hintId} className="shrink-0 border-t px-4 py-1.5 text-caption">
                Tab indents. To move focus out of the editor, press Esc, then Tab.
              </p>
            </section>
            <section
              aria-label="Preview"
              className={cn(
                "relative min-h-0 bg-white lg:block",
                pane === "preview" ? "block" : "hidden",
              )}
            >
              {frameNames.map((name, i) => (
                <HtmlBlockFrame
                  key={name}
                  name={name}
                  title={i === shown ? `Preview of ${title}` : "Next preview"}
                  onLoad={() => onFrameLoad(i)}
                  className={cn(
                    "absolute inset-0 size-full",
                    i === shown ? "visible" : "invisible",
                  )}
                />
              ))}
              {/* Mounted empty, so a screen reader hears an error when it appears. */}
              <output
                className={
                  previewError
                    ? "absolute inset-x-0 bottom-0 border-t bg-background px-4 py-2 text-sm text-destructive-text"
                    : "sr-only"
                }
              >
                {previewError}
              </output>
              {updating && !previewError ? (
                <span className="absolute end-2 top-2 rounded-md border bg-background px-2 py-0.5 text-caption">
                  Updating…
                </span>
              ) : null}
            </section>
          </div>
        )}

        {/* The preview's transport: a post into a frame keeps the draft off the
            app's origin, and keeps the token out of any URL. */}
        <form ref={form} method="post" encType="multipart/form-data" hidden>
          <input ref={tokenInput} type="hidden" name="t" />
          <input ref={htmlInput} type="hidden" name="html" />
        </form>

        <AlertDialog open={confirmDiscard} onOpenChange={setConfirmDiscard}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>Discard your changes?</AlertDialogTitle>
              <AlertDialogDescription>
                The block keeps the HTML it had when you last saved.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Keep editing</AlertDialogCancel>
              <AlertDialogAction variant="destructive" onClick={close}>
                Discard changes
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
}
