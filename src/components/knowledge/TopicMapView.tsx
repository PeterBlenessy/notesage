import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Search } from "lucide-react";
import { Button } from "@/components/ui/button";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { findOnMap, layoutTopicMap, ringNeighbour, type MapLayout, type MapNode } from "@/lib/knowledge/topic-map-layout";
import { useKnowledgeStore } from "@/stores/knowledge-store";
import { kindLabel } from "./TopicPageView";

/** Screen pixels per unit of the layout, at most. */
const MAP_SCALE = 0.74;
/** Names are drawn a little smaller once the ring is crowded. */
const CROWDED = 90;

function nodeLabel(node: MapNode): string {
  return t("knowledge.map.node", {
    name: node.name,
    kind: kindLabel(node.kind),
    documents: t("knowledge.sourceCount", { count: node.sourceCount }),
    count: node.neighbours.length,
  });
}

/** What is said about the picked topic, and the way on from it. */
function PickedTopic({
  layout,
  node,
  onPick,
  onClear,
}: {
  layout: MapLayout;
  node: MapNode;
  onPick: (index: number) => void;
  onClear: () => void;
}) {
  const shared = useMemo(() => {
    const counts = new Map<number, number>();
    for (const edge of layout.edges) {
      if (edge.a === node.index) counts.set(edge.b, edge.shared);
      else if (edge.b === node.index) counts.set(edge.a, edge.shared);
    }
    return [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]);
  }, [layout, node.index]);

  return (
    <div className="mt-3 rounded-md border border-border px-4 py-3" data-testid="knowledge-map-picked">
      <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <h2 className="min-w-0 flex-1 basis-48 break-words font-serif text-[17px] font-semibold text-foreground">
          {node.name}
        </h2>
        <span className="text-[12px] text-muted-foreground tabular-nums">
          {[
            kindLabel(node.kind),
            t("knowledge.sourceCount", { count: node.sourceCount }),
            t("knowledge.claimCount", { count: node.claimCount }),
          ].join(" · ")}
        </span>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          className="h-7 text-xs"
          onClick={() => useKnowledgeStore.getState().showTopic(node.name)}
          data-testid="knowledge-map-open"
        >
          {t("knowledge.map.open")}
        </Button>
        <Button variant="ghost" size="sm" className="h-7 text-xs text-muted-foreground" onClick={onClear}>
          {t("knowledge.map.clear")}
        </Button>
      </div>
      {shared.length === 0 ? (
        <p className="mt-3 text-xs text-muted-foreground">{t("knowledge.map.sharesNone")}</p>
      ) : (
        <nav aria-label={t("knowledge.map.shares")} className="mt-3 flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[12px] text-muted-foreground" aria-hidden="true">
            {t("knowledge.map.shares")}
          </span>
          {shared.map(([index, count]) => (
            <button
              key={index}
              type="button"
              onClick={() => onPick(index)}
              title={t("knowledge.map.shared", { count })}
              className="h-6 rounded-full border border-border px-2.5 text-[12px] text-muted-foreground transition-colors hover:bg-muted/50 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--color-accent-primary)]"
              data-testid="knowledge-map-shared"
            >
              {layout.nodes[index].name}
              <span className="ml-1.5 tabular-nums opacity-70" aria-hidden="true">
                {count}
              </span>
              <span className="sr-only">, {t("knowledge.map.shared", { count })}</span>
            </button>
          ))}
        </nav>
      )}
    </div>
  );
}

/**
 * The map: how the topics hang together, for eyes rather than for search.
 *
 * Every topic is a dot on a ring, grouped by what kind of thing it is; a
 * curve joins two topics that were found in the same document. Nothing moves
 * once it is drawn — picking a topic lights up what it is connected to and
 * dims the rest, and the same knowledge is the same picture next time.
 *
 * It draws only what is stored and says what it leaves out: how many topics
 * did not fit, and how many share a document with nothing. The list beside
 * it has every topic; this is the view of the shape, not the way to find one
 * name — though it has a finder for that too.
 */
export function TopicMapView() {
  const map = useKnowledgeStore((s) => s.map);
  const loading = useKnowledgeStore((s) => s.mapLoading);
  const layout = useMemo(() => (map ? layoutTopicMap(map) : null), [map]);

  // By name, so a refresh (a document read meanwhile) keeps what was picked.
  const [pickedName, setPickedName] = useState<string | null>(null);
  const [hovered, setHovered] = useState<number | null>(null);
  const [focused, setFocused] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  /** The one dot Tab lands on; the arrow keys move it around the ring. */
  const [cursor, setCursor] = useState(0);
  const dots = useRef(new Map<number, SVGGElement>());

  const picked = useMemo(
    () => (layout && pickedName !== null ? (layout.nodes.find((node) => node.name === pickedName) ?? null) : null),
    [layout, pickedName],
  );
  const matches = useMemo(() => (layout ? findOnMap(layout, query) : []), [layout, query]);

  useEffect(() => {
    if (layout && cursor >= layout.nodes.length) setCursor(0);
  }, [layout, cursor]);

  if (!layout || !map) {
    return (
      <p className="mt-6 text-xs text-muted-foreground" role="status" data-testid="knowledge-map-loading">
        {loading ? t("knowledge.map.loading") : ""}
      </p>
    );
  }
  if (layout.nodes.length < 2) {
    return (
      <div className="mt-16 text-center" data-testid="knowledge-map-empty">
        <p className="font-serif text-[17px] text-foreground">{t("knowledge.map.empty")}</p>
        <p className="mx-auto mt-1 max-w-sm text-xs text-muted-foreground">{t("knowledge.map.emptyHint")}</p>
      </div>
    );
  }

  // What the eye is on: the dot under the pointer or the keyboard, else the
  // picked one. Its links and neighbours are drawn strong, the rest faint.
  const lit = hovered ?? focused ?? picked?.index ?? null;
  const litNode = lit === null ? null : layout.nodes[lit];
  const near = new Set<number>(litNode ? [litNode.index, ...litNode.neighbours] : matches);
  const dimming = litNode !== null || query.trim() !== "";

  const pick = (index: number) => {
    const node = layout.nodes[index];
    setPickedName(node.name);
    setCursor(index);
  };

  const moveTo = (index: number) => {
    if (index < 0) return;
    setCursor(index);
    dots.current.get(index)?.focus();
  };

  const onDotKey = (event: KeyboardEvent<SVGGElement>, node: MapNode) => {
    if (event.key === "ArrowRight" || event.key === "ArrowDown") {
      event.preventDefault();
      moveTo(ringNeighbour(layout, node.index, 1));
    } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
      event.preventDefault();
      moveTo(ringNeighbour(layout, node.index, -1));
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      // A second Enter on the picked topic goes to its page.
      if (picked?.index === node.index) useKnowledgeStore.getState().showTopic(node.name);
      else pick(node.index);
    }
  };

  const fontSize = layout.nodes.length > CROWDED ? 13 : 15;
  const leftOut = map.totalTopics - layout.nodes.length;

  return (
    <section
      aria-label={t("knowledge.map.label")}
      className="mt-4"
      data-testid="knowledge-map"
      onKeyDown={(event) => {
        // Escape lets go of the picked topic before it leaves the map.
        if (event.key === "Escape" && pickedName !== null && !(event.target instanceof HTMLInputElement)) {
          event.preventDefault();
          setPickedName(null);
        }
      }}
    >
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <label className="flex h-8 w-full max-w-xs items-center gap-2 rounded-md border border-border px-2.5 text-xs text-muted-foreground focus-within:border-foreground/40">
          <Search className="h-3.5 w-3.5 shrink-0" strokeWidth={1.5} aria-hidden="true" />
          <input
            type="search"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && matches.length > 0) pick(matches[0]);
              // Escape empties this box and nothing else: the screen's own
              // Escape would otherwise clear the topic list's filter, which
              // is not on screen here, and leave this text standing.
              if (event.key === "Escape" && query !== "") {
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
              }
            }}
            placeholder={t("knowledge.map.find")}
            aria-label={t("knowledge.map.find")}
            className="min-w-0 flex-1 bg-transparent text-xs text-foreground placeholder:text-muted-foreground focus:outline-none"
            data-testid="knowledge-map-find"
          />
        </label>
        {query.trim() !== "" && (
          <span className="text-xs text-muted-foreground" role="status" aria-live="polite" data-testid="knowledge-map-matches">
            {matches.length === 0
              ? t("knowledge.map.noMatch", { query: query.trim() })
              : t("knowledge.map.matches", { count: matches.length })}
          </span>
        )}
      </div>

      <p className="mt-3 max-w-xl text-xs text-muted-foreground" data-testid="knowledge-map-caption">
        {t("knowledge.map.caption")}{" "}
        {leftOut > 0 && t("knowledge.map.partial", { shown: layout.nodes.length, total: map.totalTopics })}{" "}
        {map.totalLinks > map.links.length &&
          t("knowledge.map.linksPartial", { shown: map.links.length, total: map.totalLinks })}{" "}
        {layout.isolated > 0 && t("knowledge.map.isolated", { count: layout.isolated })}
      </p>
      <p className="sr-only">{t("knowledge.map.keys")}</p>

      <svg
        viewBox={`0 0 ${layout.size} ${layout.size}`}
        className="mx-auto mt-2 block h-auto w-full select-none text-foreground"
        // One scale for every map, so names are the same size on a ring of
        // three topics as on one of a hundred.
        style={{ maxWidth: Math.round(layout.size * MAP_SCALE) }}
        role="group"
        aria-label={t("knowledge.map.ring")}
        data-testid="knowledge-map-ring"
        onPointerLeave={() => setHovered(null)}
      >
        <g fill="none" stroke="currentColor" strokeLinecap="round" aria-hidden="true">
          {layout.groups.map((group) => (
            <path key={group.kind} d={group.d} strokeWidth={1} opacity={0.35} data-testid="knowledge-map-group" />
          ))}
          {layout.edges.map((edge) => {
            const strong = litNode !== null && (edge.a === litNode.index || edge.b === litNode.index);
            return (
              <path
                key={`${edge.a}:${edge.b}`}
                d={edge.d}
                strokeWidth={edge.width}
                opacity={strong ? 0.85 : dimming ? 0.05 : 0.16}
                className="transition-opacity motion-reduce:transition-none"
                data-testid="knowledge-map-edge"
                data-strong={strong || undefined}
              />
            );
          })}
        </g>

        {layout.nodes.map((node) => {
          const isPicked = picked?.index === node.index;
          const strong = !dimming || near.has(node.index);
          // Under a spotlight only the lit names are written: the names of
          // unrelated neighbours on the ring would run into them.
          const named = dimming ? near.has(node.index) : node.named;
          return (
            <g
              key={node.name}
              ref={(element) => {
                if (element) dots.current.set(node.index, element);
                else dots.current.delete(node.index);
              }}
              role="button"
              tabIndex={node.index === cursor ? 0 : -1}
              aria-label={nodeLabel(node)}
              aria-pressed={isPicked}
              className="cursor-pointer outline-none"
              opacity={strong ? 1 : 0.22}
              onClick={() => pick(node.index)}
              onPointerEnter={() => setHovered(node.index)}
              onFocus={() => setFocused(node.index)}
              onBlur={() => setFocused((current) => (current === node.index ? null : current))}
              onKeyDown={(event) => onDotKey(event, node)}
              data-testid="knowledge-map-node"
              data-name={node.name}
              data-lit={(dimming && near.has(node.index)) || undefined}
            >
              {/* A dot is a few pixels; this is what is actually aimed at. */}
              <circle cx={node.x} cy={node.y} r={Math.max(node.r + 4, 13)} fill="transparent" />
              {(isPicked || focused === node.index) && (
                <circle
                  cx={node.x}
                  cy={node.y}
                  r={node.r + 4.5}
                  fill="none"
                  strokeWidth={1.5}
                  className="stroke-[var(--color-accent-primary)]"
                />
              )}
              <circle cx={node.x} cy={node.y} r={node.r} fill="currentColor" />
              {named && (
                <text
                  x={node.labelX}
                  y={node.labelY}
                  transform={`rotate(${node.labelRotation} ${node.labelX} ${node.labelY})`}
                  textAnchor={node.labelEnd ? "end" : "start"}
                  dominantBaseline="central"
                  fontSize={fontSize}
                  fill="currentColor"
                  className={cn(isPicked && "font-semibold")}
                >
                  {node.label}
                </text>
              )}
            </g>
          );
        })}
      </svg>

      <ul className="mt-1 flex flex-wrap gap-x-4 gap-y-1 text-[12px] text-muted-foreground" aria-label={t("knowledge.map.kinds")}>
        {layout.groups.map((group) => (
          <li key={group.kind} className="tabular-nums" data-testid="knowledge-map-kind">
            {kindLabel(group.kind)} {group.count}
          </li>
        ))}
      </ul>

      {/* Said aloud when a topic is picked: its name and what it holds — not
          the whole card below, with its buttons and every topic it shares
          a document with. */}
      <p className="sr-only" role="status" aria-live="polite" data-testid="knowledge-map-announce">
        {picked
          ? [
              picked.name,
              kindLabel(picked.kind),
              t("knowledge.sourceCount", { count: picked.sourceCount }),
              t("knowledge.claimCount", { count: picked.claimCount }),
            ].join(", ")
          : ""}
      </p>
      {picked ? (
        <PickedTopic layout={layout} node={picked} onPick={pick} onClear={() => setPickedName(null)} />
      ) : (
        <p className="mt-3 text-xs text-muted-foreground" data-testid="knowledge-map-hint">
          {t("knowledge.map.pick")}
        </p>
      )}
    </section>
  );
}
