import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { t } from "@/lib/i18n";
import { log } from "@/lib/logger";
import { useKnowledgeStore } from "@/stores/knowledge-store";

interface RenameTopicDialogProps {
  /** The topic being renamed. */
  topic: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

/**
 * Show a topic under another name.
 *
 * No document and no record is rewritten: the old name is remembered as
 * another name for the topic, so documents read later under the old name
 * land here too. When the new name is a topic already, the honest thing to
 * offer is a merge — that is what the user is asking for — and it is offered
 * as its own step rather than done silently.
 */
export function RenameTopicDialog({ topic, open, onOpenChange }: RenameTopicDialogProps) {
  const [name, setName] = useState(topic);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** The name that turned out to be another topic. */
  const [existing, setExisting] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(topic);
    setBusy(false);
    setError(null);
    setExisting(null);
  }, [open, topic]);

  const wanted = name.replace(/\s+/g, " ").trim();
  const unchanged = wanted === topic;

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (err) {
      // The backend's own words are for the log; the dialog speaks the
      // app's language.
      log.warn("knowledge", "Could not rename the topic", err);
      setError(t("knowledge.rename.failed", { name: topic }));
    } finally {
      setBusy(false);
    }
  };

  const rename = () =>
    run(async () => {
      const outcome = await useKnowledgeStore.getState().renameTopic(topic, wanted);
      if (outcome === "exists") setExisting(wanted);
      else onOpenChange(false);
    });

  const merge = () =>
    run(async () => {
      if (existing === null) return;
      await useKnowledgeStore.getState().mergeTopics(topic, existing);
      onOpenChange(false);
    });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-md" data-testid="knowledge-rename-dialog">
        <DialogHeader>
          <DialogTitle>{t("knowledge.rename.title")}</DialogTitle>
          <DialogDescription>{t("knowledge.rename.description")}</DialogDescription>
        </DialogHeader>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            if (wanted !== "" && !unchanged && !busy) void rename();
          }}
        >
          <Input
            value={name}
            onChange={(event) => {
              setName(event.target.value);
              setExisting(null);
              setError(null);
            }}
            aria-label={t("knowledge.rename.label")}
            maxLength={120}
            autoFocus
            data-testid="knowledge-rename-input"
          />
          {/* Always in the tree, so a screen reader announces the text when
              it appears. */}
          <p
            className={existing !== null ? "mt-3 text-xs text-muted-foreground" : "sr-only"}
            role="status"
            data-testid="knowledge-rename-exists"
          >
            {existing !== null ? t("knowledge.rename.exists", { name: existing }) : ""}
          </p>
          {error && (
            <p className="mt-3 text-xs text-destructive" role="alert">
              {error}
            </p>
          )}
          <DialogFooter className="mt-4">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              {t("knowledge.cancel")}
            </Button>
            {existing !== null ? (
              <Button type="button" disabled={busy} onClick={() => void merge()} data-testid="knowledge-rename-merge">
                {t("knowledge.merge.into", { name: existing })}
              </Button>
            ) : (
              <Button type="submit" disabled={busy || wanted === "" || unchanged} data-testid="knowledge-rename-save">
                {t("knowledge.rename.save")}
              </Button>
            )}
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
