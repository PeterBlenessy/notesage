import type { KeyboardEvent } from "react";
import { Lightbulb } from "lucide-react";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { useFlag } from "@/stores/flag-store";
import { useInboxStore } from "@/stores/inbox-store";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { useKnowledgeDigestStore } from "@/stores/knowledge-digest-store";

/**
 * The Knowledge row, under Recordings.
 *
 * Shown only while the Labs flag is on — unlike the Inbox and Recordings,
 * which are places the phone writes to whether or not anyone has looked,
 * this one does not exist until the feature has been asked for.
 *
 * The dot means "reading right now". There is no count: a number that grows
 * with every article is not something to act on, and the one state that
 * wants attention — the connection not answering — is said on the screen
 * itself, where it can also be fixed.
 */
export function KnowledgeSection({ filter = "" }: { filter?: string }) {
  const enabled = useFlag("knowledge");
  const open = useKnowledgeStore((s) => s.open);
  const toggleKnowledge = useKnowledgeStore((s) => s.toggleKnowledge);
  const running = useKnowledgeDigestStore((s) => s.status === "running");
  // The same root the Inbox resolved; nothing to show before there is one.
  const inboxDir = useInboxStore((s) => s.dir);
  const title = t("knowledge.title");

  if (!enabled || !inboxDir) return null;
  if (filter && !title.toLowerCase().includes(filter.toLowerCase())) return null;

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      toggleKnowledge();
    }
  };

  return (
    <section aria-label={title} className="flex flex-col gap-1">
      <div
        role="button"
        tabIndex={0}
        aria-current={open ? "page" : undefined}
        data-active={open ? "true" : undefined}
        data-testid="knowledge-row"
        onClick={toggleKnowledge}
        onKeyDown={onKeyDown}
        className={cn(
          "h-7 px-2 flex items-center gap-2 rounded-sm text-[13px] transition-colors duration-150 cursor-default",
          "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)] focus-visible:z-10",
          open ? "bg-muted text-foreground font-medium" : "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
        )}
      >
        <Lightbulb
          className={cn("h-3.5 w-3.5 shrink-0", open ? "text-[var(--color-accent-primary)]" : "text-muted-foreground/70")}
          strokeWidth={1.5}
          aria-hidden="true"
        />
        <span className="truncate min-w-0 flex-1">{title}</span>
        {running && (
          <span
            role="img"
            data-testid="knowledge-running-dot"
            aria-label={t("knowledge.status.starting")}
            className="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-muted-foreground motion-reduce:animate-none"
          />
        )}
      </div>
    </section>
  );
}
