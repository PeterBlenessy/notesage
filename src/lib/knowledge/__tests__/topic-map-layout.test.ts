import { describe, expect, it } from "vitest";
import {
  findOnMap,
  layoutTopicMap,
  MAP_SIZE,
  MAX_LABEL_CHARS,
  MAX_NAMED,
  ringNeighbour,
} from "../topic-map-layout";
import type { TopicKind, TopicMap, TopicSummary } from "../types";

function topic(name: string, kind: TopicKind, sourceCount = 1): TopicSummary {
  return { name, kind, sourceCount, claimCount: sourceCount * 2, lastSeen: "2026-12-01T10:00:00Z" };
}

const MAP: TopicMap = {
  topics: [
    topic("Riksbanken", "organization", 4),
    topic("Fed", "organization", 2),
    topic("Sverige", "place", 2),
    topic("Inflation", "concept", 1),
    topic("Havet", "place", 1),
  ],
  links: [
    { a: "Riksbanken", b: "Fed", shared: 2 },
    { a: "Riksbanken", b: "Sverige", shared: 1 },
    { a: "Fed", b: "Inflation", shared: 1 },
  ],
  totalTopics: 5,
  totalLinks: 3,
};

/** Distance from the middle of the square a layout is drawn in. */
const from = (size: number) => (x: number, y: number) => Math.hypot(x - size / 2, y - size / 2);

describe("layoutTopicMap", () => {
  it("puts every topic on one ring, each in its own place", () => {
    const layout = layoutTopicMap(MAP);
    expect(layout.nodes).toHaveLength(5);
    const distance = from(layout.size);
    const radii = layout.nodes.map((node) => distance(node.x, node.y));
    for (const radius of radii) expect(radius).toBeCloseTo(radii[0], 0);
    const places = new Set(layout.nodes.map((node) => `${node.x},${node.y}`));
    expect(places.size).toBe(5);
    // Everything stays inside the square it is drawn in.
    for (const node of layout.nodes) {
      for (const value of [node.x, node.y, node.labelX, node.labelY]) {
        expect(value).toBeGreaterThan(0);
        expect(value).toBeLessThan(layout.size);
      }
    }
  });

  it("keeps topics of one kind together, in the order of the kinds", () => {
    const layout = layoutTopicMap(MAP);
    const around = [...layout.nodes].sort((a, b) => a.angle - b.angle).map((node) => node.name);
    // organization, place, concept: the order of TOPIC_KINDS; most used first within one.
    expect(around).toEqual(["Riksbanken", "Fed", "Sverige", "Havet", "Inflation"]);
    expect(layout.groups.map((group) => [group.kind, group.count])).toEqual([
      ["organization", 2],
      ["place", 2],
      ["concept", 1],
    ]);
    // A gap between two sectors is wider than the step inside one.
    const byName = Object.fromEntries(layout.nodes.map((node) => [node.name, node.angle]));
    expect(byName.Sverige - byName.Fed).toBeGreaterThan(byName.Fed - byName.Riksbanken);
  });

  it("draws a larger dot for a topic found in more documents", () => {
    const layout = layoutTopicMap(MAP);
    const r = Object.fromEntries(layout.nodes.map((node) => [node.name, node.r]));
    expect(r.Riksbanken).toBeGreaterThan(r.Fed);
    expect(r.Fed).toBeGreaterThan(r.Havet);
    expect(r.Fed).toBe(r.Sverige);
  });

  it("joins the topics that share a document, heavier the more they share", () => {
    const layout = layoutTopicMap(MAP);
    expect(layout.edges.map((edge) => [layout.nodes[edge.a].name, layout.nodes[edge.b].name, edge.shared])).toEqual([
      ["Riksbanken", "Fed", 2],
      ["Riksbanken", "Sverige", 1],
      ["Fed", "Inflation", 1],
    ]);
    expect(layout.edges[0].width).toBeGreaterThan(layout.edges[1].width);
    for (const edge of layout.edges) {
      expect(edge.d).toMatch(/^M[\d.]+ [\d.]+Q[\d.]+ [\d.]+ [\d.]+ [\d.]+$/);
      const from = layout.nodes[edge.a];
      expect(edge.d.startsWith(`M${from.x} ${from.y}Q`)).toBe(true);
    }
    const neighbours = Object.fromEntries(layout.nodes.map((node) => [node.name, node.neighbours.map((i) => layout.nodes[i].name)]));
    expect(neighbours.Riksbanken).toEqual(["Fed", "Sverige"]);
    expect(neighbours.Inflation).toEqual(["Fed"]);
    // What is linked to nothing still has its place, and is counted.
    expect(neighbours.Havet).toEqual([]);
    expect(layout.isolated).toBe(1);
  });

  it("is the same picture for the same knowledge", () => {
    expect(layoutTopicMap(MAP)).toEqual(layoutTopicMap(structuredClone(MAP)));
  });

  it("leaves out a link it cannot place rather than drawing it somewhere", () => {
    const layout = layoutTopicMap({
      ...MAP,
      links: [
        { a: "Riksbanken", b: "Nobody", shared: 3 },
        { a: "Fed", b: "Fed", shared: 3 },
        { a: "Fed", b: "Riksbanken", shared: 2 },
        { a: "Riksbanken", b: "Fed", shared: 9 },
      ],
    });
    expect(layout.edges).toHaveLength(1);
    expect(layout.edges[0]).toMatchObject({ a: 0, b: 1, shared: 2 });
  });

  it("turns the names to read outwards on both halves of the ring", () => {
    const layout = layoutTopicMap(MAP);
    const distance = from(layout.size);
    for (const node of layout.nodes) {
      expect(node.labelEnd).toBe(node.x < layout.size / 2);
      // Never upside down: within a quarter turn of level.
      expect(Math.abs(node.labelRotation)).toBeLessThanOrEqual(90);
      expect(distance(node.labelX, node.labelY)).toBeGreaterThan(distance(node.x, node.y));
    }
  });

  it("cuts a long name and names only the most used topics on a crowded ring", () => {
    const long = "A".repeat(MAX_LABEL_CHARS + 10);
    const few = layoutTopicMap({ topics: [topic(long, "other"), topic("B", "other")], links: [], totalTopics: 2, totalLinks: 0 });
    expect(Array.from(few.nodes[0].label)).toHaveLength(MAX_LABEL_CHARS);
    expect(few.nodes[0].label.endsWith("…")).toBe(true);
    expect(few.nodes[0].name).toBe(long);
    expect(few.nodes.every((node) => node.named)).toBe(true);

    const many = layoutTopicMap({
      topics: Array.from({ length: MAX_NAMED + 20 }, (_, i) => topic(`Topic ${i}`, i % 2 ? "person" : "place", 200 - i)),
      links: [],
      totalTopics: MAX_NAMED + 20,
      totalLinks: 0,
    });
    expect(many.nodes.filter((node) => node.named)).toHaveLength(MAX_NAMED / 2);
    expect(many.nodes[0].named).toBe(true);
    expect(many.nodes[MAX_NAMED + 19].named).toBe(false);
    // Dots on a crowded ring do not run into each other.
    const around = [...many.nodes].sort((a, b) => a.angle - b.angle);
    for (let i = 1; i < around.length; i++) {
      const gap = Math.hypot(around[i].x - around[i - 1].x, around[i].y - around[i - 1].y);
      expect(gap).toBeGreaterThan(around[i].r + around[i - 1].r);
    }
  });

  it("draws a small ring for a few topics and never a larger one than the largest", () => {
    const few = layoutTopicMap(MAP);
    const many = layoutTopicMap({
      topics: Array.from({ length: 200 }, (_, i) => topic(`T${i}`, "concept", 1)),
      links: [],
      totalTopics: 200,
      totalLinks: 0,
    });
    expect(few.size).toBeLessThan(many.size);
    expect(many.size).toBe(MAP_SIZE);
    // The room for names is the same on both: text is drawn at one size.
    const radius = (layout: typeof few) => from(layout.size)(layout.nodes[0].x, layout.nodes[0].y);
    expect(few.size / 2 - radius(few)).toBeCloseTo(many.size / 2 - radius(many), 0);
  });

  it("files a kind it does not know under the general one, and survives an empty map", () => {
    const odd = layoutTopicMap({
      topics: [{ ...topic("X", "other"), kind: "gadget" as TopicKind }, topic("Y", "person")],
      links: [],
      totalTopics: 2,
      totalLinks: 0,
    });
    expect(odd.nodes[0].kind).toBe("other");
    expect(odd.groups.map((group) => group.kind)).toEqual(["person", "other"]);

    const empty = layoutTopicMap({ topics: [], links: [], totalTopics: 0, totalLinks: 0 });
    expect(empty).toMatchObject({ nodes: [], edges: [], groups: [], isolated: 0 });
    const one = layoutTopicMap({ topics: [topic("Alone", "person")], links: [], totalTopics: 1, totalLinks: 0 });
    expect(Number.isFinite(one.nodes[0].x) && Number.isFinite(one.nodes[0].r)).toBe(true);
  });
});

describe("walking and searching the map", () => {
  const layout = layoutTopicMap(MAP);
  const name = (index: number) => layout.nodes[index].name;

  it("steps around the ring in the order it is drawn, and wraps", () => {
    expect(name(ringNeighbour(layout, 0, 1))).toBe("Fed");
    expect(name(ringNeighbour(layout, 1, 1))).toBe("Sverige");
    expect(name(ringNeighbour(layout, 0, -1))).toBe("Inflation");
    expect(name(ringNeighbour(layout, 3, 1))).toBe("Riksbanken");
    expect(name(ringNeighbour(layout, 99, 1))).toBe("Riksbanken");
    expect(ringNeighbour(layoutTopicMap({ topics: [], links: [], totalTopics: 0, totalLinks: 0 }), 0, 1)).toBe(-1);
  });

  it("finds topics by a part of their name, whatever the case", () => {
    expect(findOnMap(layout, "RIKS").map(name)).toEqual(["Riksbanken"]);
    expect(findOnMap(layout, "e").map(name)).toEqual(["Riksbanken", "Fed", "Sverige", "Havet"]);
    expect(findOnMap(layout, "  ")).toEqual([]);
    expect(findOnMap(layout, "zzz")).toEqual([]);
  });
});
