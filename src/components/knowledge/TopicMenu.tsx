import { useState } from "react";
import { MoreHorizontal } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { t } from "@/lib/i18n";
import { log } from "@/lib/logger";
import { MIN_CHECK_CLAIMS } from "@/lib/knowledge/contradictions";
import type { TopicPage } from "@/lib/knowledge/types";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { MergeTopicDialog } from "./MergeTopicDialog";
import { RenameTopicDialog } from "./RenameTopicDialog";
import { exportTopic, runTopicCheck } from "./topicActions";

/**
 * The topic's own actions, behind one quiet button: the page is for reading,
 * and none of these is something you do on every visit.
 *
 * The dialogs are siblings of the menu, not children of its items — a dialog
 * opened from inside a menu item is unmounted with the menu.
 */
export function TopicMenu({ page }: { page: TopicPage }) {
  const checking = useKnowledgeStore((s) => s.checking !== null);
  const [renaming, setRenaming] = useState(false);
  const [merging, setMerging] = useState(false);

  const clearCheck = () => {
    useKnowledgeStore
      .getState()
      .clearCheck()
      .catch((error: unknown) => {
        log.warn("knowledge", "Could not remove the topic's check", error);
        toast.error(t("knowledge.check.clearFailed"));
      });
  };

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={t("knowledge.topic.actions", { name: page.name })}
            className="shrink-0 text-muted-foreground"
            data-testid="knowledge-topic-menu"
          >
            <MoreHorizontal strokeWidth={1.5} aria-hidden="true" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end">
          <DropdownMenuItem onSelect={() => setRenaming(true)} data-testid="knowledge-action-rename">
            {t("knowledge.rename.action")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => setMerging(true)} data-testid="knowledge-action-merge">
            {t("knowledge.merge.action")}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem
            disabled={checking || page.claims.length < MIN_CHECK_CLAIMS}
            onSelect={() => void runTopicCheck()}
            data-testid="knowledge-action-check"
          >
            {page.check ? t("knowledge.check.again") : t("knowledge.check.action")}
          </DropdownMenuItem>
          {page.check && (
            <DropdownMenuItem onSelect={clearCheck} data-testid="knowledge-action-clear-check">
              {t("knowledge.check.clear")}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={() => void exportTopic(page)} data-testid="knowledge-action-export">
            {t("knowledge.export.action")}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      <RenameTopicDialog topic={page.name} open={renaming} onOpenChange={setRenaming} />
      <MergeTopicDialog topic={page.name} open={merging} onOpenChange={setMerging} />
    </>
  );
}
