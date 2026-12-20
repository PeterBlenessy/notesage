import { TOPIC_KINDS, type TopicKind, type TopicMap } from "./types";

/**
 * Where everything on the map of topics goes.
 *
 * A ring. Every topic is a dot on it, the topics of one kind (people,
 * places, ideas…) sit together in a sector, and a curve through the middle
 * joins two topics that share a document. The more documents a topic is
 * spoken of in, the larger its dot; the more two topics share, the heavier
 * the curve.
 *
 * A ring rather than a force-directed tangle for three reasons. It is laid
 * out once and never moves: the same knowledge is the same picture tomorrow,
 * and selecting something rearranges nothing. Every topic has a place whether
 * or not it is linked to anything, so what is absent can be seen. And it
 * needs no simulation, so it is a pure function — testable, and identical on
 * every machine.
 *
 * Only what is stored is drawn: a link is two topics found in the same
 * document, nothing inferred.
 */

/** The ring's radius (SVG user units): small for a handful of topics, so
 *  three dots are not strung along a ring made for three hundred. */
const MIN_RADIUS = 120;
const MAX_RADIUS = 300;
const RADIUS_PER_TOPIC = 9;
/** Room outside the ring for the names. */
const LABEL_ROOM = 200;
/** The side of the square the largest map is laid out in. */
export const MAP_SIZE = 2 * (MAX_RADIUS + LABEL_ROOM);
/** Empty slots between two sectors. */
const GROUP_GAP_SLOTS = 1.5;
/** A dot is never smaller or larger than this. */
const MIN_DOT = 3.5;
const MAX_DOT = 11;
/** With more topics than this, only the most used are named until one is
 *  picked: the names of neighbours on the ring would run into each other. */
export const MAX_NAMED = 64;
/** A name on the ring is cut to this many characters. */
export const MAX_LABEL_CHARS = 24;

export interface MapNode {
  /** Position in `TopicMap.topics`: most used first. */
  index: number;
  name: string;
  /** The name as written on the ring. */
  label: string;
  kind: TopicKind;
  sourceCount: number;
  claimCount: number;
  /** Clockwise from twelve o'clock, in radians, in [0, 2π). */
  angle: number;
  x: number;
  y: number;
  /** The dot's radius. */
  r: number;
  /** Where the name starts, and how it is turned to read outwards. */
  labelX: number;
  labelY: number;
  /** Degrees to rotate the name by, about (`labelX`, `labelY`). */
  labelRotation: number;
  /** The name runs towards the ring (left half) rather than away from it. */
  labelEnd: boolean;
  /** Named when nothing is picked. */
  named: boolean;
  /** The topics this one shares a document with, by `index`. */
  neighbours: number[];
}

export interface MapEdge {
  /** `index` of the two topics; `a` is the more used one. */
  a: number;
  b: number;
  shared: number;
  /** SVG path data. */
  d: string;
  width: number;
}

export interface MapGroup {
  kind: TopicKind;
  count: number;
  /** The sector's stretch of the ring, as SVG path data. */
  d: string;
}

export interface MapLayout {
  /** The side of the square everything is laid out in. */
  size: number;
  nodes: MapNode[];
  edges: MapEdge[];
  groups: MapGroup[];
  /** Topics drawn that share a document with no other drawn topic. */
  isolated: number;
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

/** The point at `angle` (clockwise from twelve o'clock) and `radius` from
 *  the middle of a square whose half side is `center`. */
function polar(center: number, angle: number, radius: number): { x: number; y: number } {
  return { x: center + radius * Math.sin(angle), y: center - radius * Math.cos(angle) };
}

function clip(name: string): string {
  const chars = Array.from(name);
  return chars.length > MAX_LABEL_CHARS ? `${chars.slice(0, MAX_LABEL_CHARS - 1).join("").trimEnd()}…` : name;
}

function arcPath(center: number, start: number, end: number, radius: number): string {
  const from = polar(center, start, radius);
  const to = polar(center, end, radius);
  const large = end - start > Math.PI ? 1 : 0;
  return `M${round(from.x)} ${round(from.y)}A${radius} ${radius} 0 ${large} 1 ${round(to.x)} ${round(to.y)}`;
}

/** The smaller angle between two directions, in [0, π]. */
function separation(a: number, b: number): number {
  const delta = Math.abs(a - b) % (2 * Math.PI);
  return delta > Math.PI ? 2 * Math.PI - delta : delta;
}

function isKind(kind: string): kind is TopicKind {
  return (TOPIC_KINDS as readonly string[]).includes(kind);
}

/**
 * Lay the map out. Deterministic: the same `map` gives the same layout,
 * to the tenth of a unit.
 *
 * A link naming a topic that is not in `map.topics`, or a topic twice, is
 * left out rather than drawn somewhere wrong.
 */
export function layoutTopicMap(map: TopicMap): MapLayout {
  const topics = map.topics;
  const kinds = TOPIC_KINDS.filter((kind) => topics.some((topic) => (isKind(topic.kind) ? topic.kind : "other") === kind));
  const gaps = kinds.length > 1 ? kinds.length * GROUP_GAP_SLOTS : 0;
  const step = topics.length > 0 ? (2 * Math.PI) / (topics.length + gaps) : 0;
  const ring = Math.max(MIN_RADIUS, Math.min(MAX_RADIUS, 60 + topics.length * RADIUS_PER_TOPIC));
  const center = ring + LABEL_ROOM;
  // A dot may fill two thirds of its slot on the ring at most.
  const slotArc = step * ring;
  const largest = Math.max(1, ...topics.map((topic) => topic.sourceCount));
  const cap = Math.max(MIN_DOT, Math.min(MAX_DOT, slotArc / 3));

  const nodes: MapNode[] = new Array<MapNode>(topics.length);
  const groups: MapGroup[] = [];
  let cursor = gaps > 0 ? (GROUP_GAP_SLOTS / 2) * step : 0;
  for (const kind of kinds) {
    const start = cursor;
    let count = 0;
    topics.forEach((topic, index) => {
      if ((isKind(topic.kind) ? topic.kind : "other") !== kind) return;
      const angle = cursor + step / 2;
      cursor += step;
      count += 1;
      const at = polar(center, angle, ring);
      // Area, not radius, in proportion: a topic in four documents should not
      // look sixteen times one in a single document.
      const r = MIN_DOT + (cap - MIN_DOT) * Math.sqrt(topic.sourceCount / largest);
      const label = polar(center, angle, ring + cap + 8);
      const left = angle > Math.PI;
      const degrees = (angle * 180) / Math.PI - 90;
      nodes[index] = {
        index,
        name: topic.name,
        label: clip(topic.name),
        kind,
        sourceCount: topic.sourceCount,
        claimCount: topic.claimCount,
        angle,
        x: round(at.x),
        y: round(at.y),
        r: round(r),
        labelX: round(label.x),
        labelY: round(label.y),
        labelRotation: round(left ? degrees - 180 : degrees),
        labelEnd: left,
        named: topics.length <= MAX_NAMED || index < MAX_NAMED / 2,
        neighbours: [],
      };
    });
    groups.push({ kind, count, d: arcPath(center, start + step * 0.15, cursor - step * 0.15, ring) });
    cursor += gaps > 0 ? GROUP_GAP_SLOTS * step : 0;
  }

  const byName = new Map<string, number>();
  topics.forEach((topic, index) => {
    if (!byName.has(topic.name)) byName.set(topic.name, index);
  });
  const edges: MapEdge[] = [];
  const seen = new Set<string>();
  for (const link of map.links) {
    const first = byName.get(link.a);
    const second = byName.get(link.b);
    if (first === undefined || second === undefined || first === second) continue;
    const a = Math.min(first, second);
    const b = Math.max(first, second);
    const key = `${a}:${b}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const from = nodes[a];
    const to = nodes[b];
    // The curve is pulled towards the middle of the ring: hard for topics on
    // opposite sides, gently for neighbours, so a link between two topics
    // side by side does not swing all the way in.
    const pull = 0.25 + 0.6 * (1 - separation(from.angle, to.angle) / Math.PI);
    const cx = center + ((from.x + to.x) / 2 - center) * pull;
    const cy = center + ((from.y + to.y) / 2 - center) * pull;
    edges.push({
      a,
      b,
      shared: link.shared,
      d: `M${from.x} ${from.y}Q${round(cx)} ${round(cy)} ${to.x} ${to.y}`,
      width: round(Math.min(6, 1.4 + Math.log2(Math.max(1, link.shared)))),
    });
    from.neighbours.push(b);
    to.neighbours.push(a);
  }

  return {
    size: 2 * center,
    nodes,
    edges,
    groups,
    isolated: nodes.filter((node) => node.neighbours.length === 0).length,
  };
}

/** The next topic around the ring from `index`, clockwise or not: the order
 *  the arrow keys walk the map in. */
export function ringNeighbour(layout: MapLayout, index: number, direction: 1 | -1): number {
  const order = [...layout.nodes].sort((a, b) => a.angle - b.angle).map((node) => node.index);
  if (order.length === 0) return -1;
  const at = order.indexOf(index);
  if (at === -1) return order[0];
  return order[(at + direction + order.length) % order.length];
}

/** The drawn topics whose name contains `query`, ignoring case; most used
 *  first. Empty for an empty query. */
export function findOnMap(layout: MapLayout, query: string): number[] {
  const needle = query.trim().toLocaleLowerCase();
  if (needle === "") return [];
  return layout.nodes.filter((node) => node.name.toLocaleLowerCase().includes(needle)).map((node) => node.index);
}
