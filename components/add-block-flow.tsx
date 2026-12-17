"use client";

import { useState } from "react";
import dynamic from "next/dynamic";
import { useRouter } from "next/navigation";
import { ChevronLeftIcon, Code, ImageIcon, PlusIcon } from "lucide-react";
import { toast } from "sonner";

import {
  getMyProfileAction,
  uploadHtmlColumnAction,
  uploadTextColumnAction,
} from "@/lib/colosseum/actions";
import {
  HTML_BLOCK_MAX_BYTES,
  NEW_HTML_BLOCK_SOURCE,
  htmlFileTitle,
  htmlSourceTooLarge,
  isHtmlDocument,
  isHtmlFile,
  tailwindErrorMessage,
} from "@/lib/html-block";
import { isURL } from "@/lib/utils";
import type { Channel } from "@/lib/colosseum/channel";
import type { Column } from "@/lib/colosseum/column";
import {
  addFailureMessage,
  createFileBlock,
  createUrlBlock,
  fileProblem,
} from "@/components/block-ingest";
import CreateChannelForm from "@/components/create-channel-form";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useMediaQuery, VIEW_ONLY_QUERY } from "@/components/use-media-query";

// The HTML editor brings CodeMirror with it, so it loads only when someone
// starts a new HTML block (and warms on hover of the button that does).
const loadHtmlEditor = () => import("@/components/html-editor/html-editor-dialog");
const HtmlEditorDialog = dynamic(loadHtmlEditor, { ssr: false });

export type PickableChannel = { id: number; title: string; private: boolean };

// Shared state machine for the quick-add flow: paste/type block content,
// Continue, then pick which channel to drop it in. A URL becomes a link block
// (and kicks off a screenshot), an image/video/PDF becomes a media block, a
// pasted HTML document or an .html file an HTML block, anything else a text
// block. Both the mobile drawer and the desktop modal drive this
// exact hook + body, so the behaviour can never drift — only the shell differs.
//
// With `channelId` the flow skips the channel step and adds straight to that
// channel (the canvas's Add, which already knows where the block goes), and
// `onAdded` hears about the new block.
export function useAddBlockFlow(
  channels: PickableChannel[],
  options: { channelId?: number; onAdded?: (column: Column) => void } = {},
) {
  const [open, setOpen] = useState(false);
  const [step, setStep] = useState<"content" | "channel" | "new-channel">("content");
  const [text, setText] = useState("");
  const [file, setFile] = useState<File | null>(null);
  // A pasted HTML document is offered as an HTML block; this keeps it text.
  const [htmlAsText, setHtmlAsText] = useState(false);
  // Source written in the HTML editor, which becomes an HTML block.
  const [htmlSource, setHtmlSource] = useState<string | null>(null);
  // The editor stays mounted once opened so closing it animates; `session`
  // remounts it fresh on each opening.
  const [htmlEditor, setHtmlEditor] = useState({ mounted: false, open: false, session: 0 });
  const [submitting, setSubmitting] = useState(false);
  const [channelQuery, setChannelQuery] = useState("");
  const router = useRouter();

  const hasContent = file != null || htmlSource != null || text.trim() !== "";
  const pastedHtml = file == null && !htmlAsText && isHtmlDocument(text);
  const q = channelQuery.trim().toLowerCase();
  const filteredChannels = q ? channels.filter((c) => c.title.toLowerCase().includes(q)) : channels;

  const reset = () => {
    setStep("content");
    setText("");
    setFile(null);
    setHtmlAsText(false);
    setHtmlSource(null);
    setHtmlEditor((e) => ({ ...e, open: false }));
    setSubmitting(false);
    setChannelQuery("");
  };

  const openHtmlEditor = () =>
    setHtmlEditor((e) => ({ mounted: true, open: true, session: e.session + 1 }));
  const setHtmlEditorOpen = (next: boolean) => setHtmlEditor((e) => ({ ...e, open: next }));
  const warmHtmlEditor = () => void loadHtmlEditor();

  const onOpenChange = (next: boolean) => {
    setOpen(next);
    if (!next) reset();
  };

  const pickFile = (selected: File | undefined) => {
    if (!selected) return;
    const problem = isHtmlFile(selected)
      ? selected.size > HTML_BLOCK_MAX_BYTES
        ? "That file is too large (max 1MB)."
        : null
      : fileProblem(selected);
    if (problem) {
      toast.error(problem);
      return;
    }
    setFile(selected);
    setText("");
    setHtmlSource(null);
  };

  // `written` is the editor's source when it adds straight from the editor, before
  // the state it just set has landed.
  const addToChannel = async (
    channelId: number,
    written: string | null = htmlSource,
  ): Promise<boolean> => {
    if (submitting) return false;
    setSubmitting(true);
    try {
      let added: Column;
      let tailwindError: string | null = null;
      if (written != null) {
        if (htmlSourceTooLarge(written)) throw new Error("That HTML is too large (max 1MB).");
        ({ block: added, tailwindError } = await uploadHtmlColumnAction({
          channelId,
          html: written,
        }));
      } else if (file && isHtmlFile(file)) {
        const html = await file.text();
        // Checked again here because a file's size counts bytes before any
        // decoding, and the server's cap counts the UTF-8 source.
        if (htmlSourceTooLarge(html)) throw new Error("That file is too large (max 1MB).");
        ({ block: added, tailwindError } = await uploadHtmlColumnAction({
          channelId,
          html,
          title: htmlFileTitle(file.name, html),
        }));
      } else if (file) {
        added = await createFileBlock(channelId, file);
      } else if (isURL(text)) {
        // Warms a plain link's screenshot in the background, so the preview is
        // ready by the time the channel is opened.
        added = await createUrlBlock(channelId, text);
      } else if (pastedHtml) {
        if (htmlSourceTooLarge(text)) throw new Error("That HTML is too large (max 1MB).");
        ({ block: added, tailwindError } = await uploadHtmlColumnAction({ channelId, html: text }));
      } else {
        added = await uploadTextColumnAction({ channelId, text });
      }
      options.onAdded?.(added);
      if (tailwindError) {
        // Stays until dismissed: it carries the compiler's message to read.
        toast.warning(tailwindErrorMessage(tailwindError), {
          duration: Infinity,
          closeButton: true,
        });
      } else {
        toast.success("Block added.");
      }
      onOpenChange(false);
      return true;
    } catch (e) {
      console.error(e);
      toast.error(await addFailureMessage(e, "Couldn't add that block. Please try again."));
      setSubmitting(false);
      return false;
    }
  };

  // Create-then-add is two writes. If the add fails the channel still exists,
  // so open it rather than leaving behind an empty one nobody saw.
  const addToNewChannel = async (channel: Channel) => {
    if (await addToChannel(channel.id)) {
      // The channel lists are server-rendered, so pull the new one in.
      router.refresh();
      return;
    }
    const profile = await getMyProfileAction();
    if (profile) router.push(`/${profile.handle}/${channel.id}`);
    onOpenChange(false);
  };

  const title =
    step === "content"
      ? "Add a column"
      : step === "new-channel"
        ? "New channel"
        : "Add to which channel?";

  return {
    open,
    onOpenChange,
    step,
    setStep,
    text,
    setText,
    file,
    setFile,
    pickFile,
    pastedHtml,
    htmlAsText,
    setHtmlAsText,
    htmlSource,
    setHtmlSource,
    htmlEditor,
    openHtmlEditor,
    setHtmlEditorOpen,
    warmHtmlEditor,
    submitting,
    channelQuery,
    setChannelQuery,
    hasContent,
    filteredChannels,
    channels,
    addToChannel,
    addToNewChannel,
    title,
    fixedChannelId: options.channelId ?? null,
  };
}

export type AddBlockFlow = ReturnType<typeof useAddBlockFlow>;

// The body (content → channel picker → inline channel form), shell-agnostic.
// `tall` fills a shell of a fixed height (the drawer, which must not resize
// between steps — see add-block-drawer.tsx); the modal omits it and sizes to
// its content.
// `advanceOnEnter` makes Enter go to the channel step (Shift+Enter still
// inserts a newline) — desktop only; a mobile soft-keyboard Enter should stay a
// newline.
export function AddBlockBody(props: {
  flow: AddBlockFlow;
  tall?: boolean;
  advanceOnEnter?: boolean;
}) {
  const { flow } = props;
  const { htmlEditor, fixedChannelId } = flow;
  return (
    <>
      <AddBlockStep {...props} />
      {/* Outside the steps, so moving on to the channel picker doesn't
          unmount it mid-animation. */}
      {htmlEditor.mounted ? (
        <HtmlEditorDialog
          key={htmlEditor.session}
          open={htmlEditor.open}
          onOpenChange={flow.setHtmlEditorOpen}
          target={{
            kind: "new",
            // A pasted document opens as itself.
            initial: flow.htmlSource ?? (flow.pastedHtml ? flow.text : NEW_HTML_BLOCK_SOURCE),
            doneLabel: fixedChannelId != null ? "Add block" : "Continue",
          }}
          onDraft={flow.setHtmlSource}
          onDone={async (source) => {
            flow.setHtmlSource(source);
            if (fixedChannelId != null) return flow.addToChannel(fixedChannelId, source);
            flow.setStep("channel");
            return true;
          }}
        />
      ) : null}
    </>
  );
}

function AddBlockStep({
  flow,
  tall = false,
  advanceOnEnter = false,
}: {
  flow: AddBlockFlow;
  tall?: boolean;
  advanceOnEnter?: boolean;
}) {
  const {
    step,
    setStep,
    text,
    setText,
    file,
    setFile,
    pickFile,
    pastedHtml,
    htmlAsText,
    setHtmlAsText,
    htmlSource,
    setHtmlSource,
    openHtmlEditor,
    warmHtmlEditor,
    submitting,
    channelQuery,
    setChannelQuery,
    hasContent,
    filteredChannels,
    channels,
    addToChannel,
    addToNewChannel,
    fixedChannelId,
  } = flow;
  // HTML blocks are written at a keyboard: phones and touch-first devices
  // can add one by paste or file, but don't get the editor.
  const canWriteHtml = !useMediaQuery(VIEW_ONLY_QUERY);
  // A pasted document can go in as either kind; the row says which and flips it.
  const showHtmlChoice = file == null && isHtmlDocument(text);
  // Continue goes to the channel picker, or straight in when the channel is
  // already decided.
  const advance = () => {
    if (fixedChannelId != null) void addToChannel(fixedChannelId);
    else setStep("channel");
  };

  if (step === "content") {
    if (htmlSource != null) {
      // Written in the editor: the summary stands in for the textarea, so a
      // stray keystroke can't replace a page someone wrote.
      const lines = htmlSource.split("\n").length;
      return (
        <div className={`flex flex-col gap-3 px-4 pb-6 ${tall ? "min-h-0 flex-1" : ""}`}>
          <div className="flex flex-wrap items-center gap-2 rounded-md border p-3 text-sm">
            <Code className="size-4 shrink-0 text-muted-foreground" aria-hidden />
            <span className="min-w-0 flex-1">
              HTML block{" "}
              <span className="text-muted-foreground">
                · {lines} {lines === 1 ? "line" : "lines"}
              </span>
            </span>
            <Button type="button" variant="outline" size="sm" onClick={openHtmlEditor}>
              Edit
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label="Remove the HTML block"
              onClick={() => setHtmlSource(null)}
            >
              Remove
            </Button>
          </div>
          <Button
            className={`w-full ${tall ? "mt-auto" : ""}`}
            disabled={submitting}
            onClick={advance}
          >
            {fixedChannelId != null ? "Add" : "Continue"}
          </Button>
        </div>
      );
    }

    return (
      <div className={`flex flex-col gap-3 px-4 pb-6 ${tall ? "min-h-0 flex-1" : ""}`}>
        <Textarea
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (e.target.value) setFile(null);
            // A new document gets offered as HTML again.
            if (!e.target.value.trim()) setHtmlAsText(false);
          }}
          onPaste={(e) => {
            const img = Array.from(e.clipboardData.files).find((f) => f.type.startsWith("image/"));
            if (img) {
              e.preventDefault();
              pickFile(img);
            }
          }}
          onKeyDown={(e) => {
            // Enter advances to the channel step; Shift+Enter inserts a newline.
            if (advanceOnEnter && e.key === "Enter" && !e.shiftKey && hasContent) {
              e.preventDefault();
              advance();
            }
          }}
          placeholder="Paste a link or an image, or type text…"
          aria-label="Block content"
          className="min-h-28 resize-none p-3 leading-normal"
        />

        {/* The status region stays mounted so a screen reader hears the
            offer when a paste turns it on. */}
        <div
          className={
            showHtmlChoice
              ? "flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground"
              : "sr-only"
          }
        >
          <output>
            {pastedHtml ? "Adds as an HTML block." : showHtmlChoice ? "Adds as a text block." : ""}
          </output>
          {showHtmlChoice ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={() => setHtmlAsText(!htmlAsText)}
            >
              {pastedHtml ? "Add as text instead" : "Add as HTML instead"}
            </Button>
          ) : null}
        </div>

        {file ? (
          // Keep a way back: the input unmounts once a file is picked, and the
          // next press uploads, so a mis-picked 100MB video had no exit short of
          // typing text and deleting it again.
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <span className="truncate">File: {file.name}</span>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={`Remove ${file.name}`}
              onClick={() => setFile(null)}
            >
              Remove
            </Button>
          </div>
        ) : (
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-sm text-sm text-muted-foreground underline focus-within:ring-2 focus-within:ring-ring focus-within:ring-offset-2 focus-within:ring-offset-background">
            <ImageIcon size={16} />
            Upload an image, video, PDF, or HTML file
            <input
              type="file"
              accept="image/*,video/mp4,video/webm,video/quicktime,video/ogg,application/pdf,text/html,.html,.htm"
              className="sr-only"
              onChange={(e) => {
                pickFile(e.target.files?.[0]);
                e.target.value = "";
              }}
            />
          </label>
        )}

        {canWriteHtml && !file ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="self-start"
            onClick={openHtmlEditor}
            onPointerEnter={warmHtmlEditor}
            onFocus={warmHtmlEditor}
          >
            <Code className="size-3.5" aria-hidden />
            {pastedHtml ? "Open in HTML editor" : "New HTML block"}
          </Button>
        ) : null}

        {/* Pinned to the bottom of the sheet, where the thumb is. */}
        <Button
          className={`w-full ${tall ? "mt-auto" : ""}`}
          disabled={!hasContent || submitting}
          onClick={advance}
        >
          {fixedChannelId != null ? "Add" : "Continue"}
        </Button>
      </div>
    );
  }

  if (step === "new-channel") {
    return (
      <div
        className={`flex flex-col gap-3 px-4 pb-6 ${tall ? "min-h-0 flex-1 overflow-y-auto" : ""}`}
      >
        <CreateChannelForm submitLabel="Create and add" onCreated={addToNewChannel} />
        <Button
          variant="ghost"
          size="sm"
          className={tall ? "mt-auto" : ""}
          onClick={() => setStep("channel")}
        >
          <ChevronLeftIcon size={16} /> Back
        </Button>
      </div>
    );
  }

  return (
    <div className={`flex flex-col gap-3 px-4 pb-6 ${tall ? "min-h-0 flex-1" : ""}`}>
      {channels.length > 0 ? (
        <Input
          type="search"
          value={channelQuery}
          onChange={(e) => setChannelQuery(e.target.value)}
          placeholder="Search channels…"
          aria-label="Search channels"
          className="shrink-0"
        />
      ) : null}
      {/* In the sheet the list shrink-wraps a short channel list and
          shrinks to fit a long one — min-h-0 is what lets a flex child
          shrink past its content. The modal's shell has no height to
          shrink against, so there it stays capped. */}
      <ul
        className={`flex flex-col divide-y overflow-y-auto rounded-md border ${tall ? "min-h-0" : "max-h-[40dvh]"}`}
      >
        {filteredChannels.map((channel) => (
          <li key={channel.id}>
            <button
              type="button"
              disabled={submitting}
              onClick={() => addToChannel(channel.id)}
              className={`flex w-full items-center justify-between gap-2 p-3 text-left text-sm hover:bg-accent disabled:opacity-50 ${channel.private ? "bg-red-500/5" : ""}`}
            >
              <span className="truncate">{channel.title}</span>
              {channel.private ? <span className="shrink-0 text-caption">private</span> : null}
            </button>
          </li>
        ))}
        {filteredChannels.length === 0 && channels.length > 0 ? (
          <li className="p-3 text-caption">No channels match that search.</li>
        ) : null}
        {/* Always last, so somebody with no channels — or a search that
            matches none — has somewhere to go other than back. */}
        <li>
          <button
            type="button"
            disabled={submitting}
            onClick={() => setStep("new-channel")}
            className="flex w-full items-center gap-2 p-3 text-left text-sm hover:bg-accent disabled:opacity-50"
          >
            <PlusIcon size={16} className="shrink-0" />
            <span>New channel…</span>
          </button>
        </li>
      </ul>

      {/* Pinned to the bottom of the sheet, so it doesn't move as the list
          length changes and the slack above it stays draggable. */}
      <Button
        variant="ghost"
        size="sm"
        className={tall ? "mt-auto" : ""}
        disabled={submitting}
        onClick={() => setStep("content")}
      >
        <ChevronLeftIcon size={16} /> Back
      </Button>
    </div>
  );
}
