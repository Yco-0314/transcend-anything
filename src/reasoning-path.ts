import { withReasoningBudget, type ReasoningProblem } from "./reasoning-family.ts";

const policiesV1 = ["heap-dijkstra", "heap-dijkstra-high-tie", "scan-dijkstra"] as const;
const structuralPolicy = "structural-shortest-path";
const policiesV2 = [structuralPolicy, policiesV1[1], policiesV1[2]] as const;
const maxVertices = 64;
const maxEdges = 512;

type Edge = [from: number, to: number, weight: number];
type Graph = { vertices: number; source: number; target: number; edges: Edge[] };
type Answer = { distance: null } | { distance: number; route: number[] };
type Entry = { vertex: number; distance: number };
type Charge = (units?: number) => void;

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function integer(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function parseGraph(input: unknown): Graph {
  if (!object(input) || Object.keys(input).length !== 4 || !["vertices", "source", "target", "edges"].every((key) => Object.hasOwn(input, key))) {
    throw new Error("Invalid weighted path input. Provide vertices, source, target, and edges.");
  }
  const { vertices, source, target, edges } = input;
  if (!integer(vertices, 1, maxVertices) || !integer(source, 0, vertices - 1) || !integer(target, 0, vertices - 1) ||
      !Array.isArray(edges) || edges.length > maxEdges) {
    throw new Error("Invalid weighted path graph size or endpoint.");
  }
  // A simple path plus one relaxation edge uses at most this many weighted terms.
  const maxWeight = Math.floor(Number.MAX_SAFE_INTEGER / vertices);
  const validated: Edge[] = [];
  for (const edge of edges) {
    if (!Array.isArray(edge) || edge.length !== 3 || !integer(edge[0], 0, vertices - 1) ||
        !integer(edge[1], 0, vertices - 1) || !integer(edge[2], 0, maxWeight)) {
      throw new Error("Invalid weighted path edge. Use directed endpoints and exact nonnegative integer weights.");
    }
    validated.push([edge[0], edge[1], edge[2]]);
  }
  return { vertices, source, target, edges: validated };
}

function normalize({ vertices, edges, ...endpoints }: Graph): Graph {
  const byPair = new Map<number, Edge>();
  for (const edge of edges) {
    const [from, to, weight] = edge;
    if (from === to) continue;
    const pair = from * vertices + to;
    const current = byPair.get(pair);
    if (!current || current[2] > weight) byPair.set(pair, edge);
  }
  const canonical = [...byPair.entries()].sort(([left], [right]) => left - right).map(([, edge]) => edge);
  return { vertices, ...endpoints, edges: canonical };
}

class MinHeap {
  entries: Entry[] = [];
  charge: Charge;
  preferHigherVertex: boolean;

  constructor(charge: Charge, preferHigherVertex: boolean) {
    this.charge = charge;
    this.preferHigherVertex = preferHigherVertex;
  }

  before(left: Entry, right: Entry) {
    this.charge();
    if (left.distance !== right.distance) return left.distance < right.distance;
    return this.preferHigherVertex ? left.vertex > right.vertex : left.vertex < right.vertex;
  }

  add(entry: Entry) {
    this.charge();
    const entries = this.entries;
    let child = entries.length;
    entries.push(entry);
    while (child > 0) {
      const parent = Math.floor((child - 1) / 2);
      if (!this.before(entry, entries[parent])) break;
      entries[child] = entries[parent];
      child = parent;
    }
    entries[child] = entry;
  }

  take(): Entry | undefined {
    this.charge();
    const entries = this.entries;
    const first = entries[0];
    const last = entries.pop();
    if (entries.length === 0 || !last) return first;
    let parent = 0;
    while (parent * 2 + 1 < entries.length) {
      let child = parent * 2 + 1;
      if (child + 1 < entries.length && this.before(entries[child + 1], entries[child])) child++;
      if (!this.before(entries[child], last)) break;
      entries[parent] = entries[child];
      parent = child;
    }
    entries[parent] = last;
    return first;
  }
}

function selectLinear(distances: number[], settled: boolean[], charge: Charge): Entry | undefined {
  charge();
  let best = Infinity;
  let selected = -1;
  for (let vertex = 0; vertex < distances.length; vertex++) {
    charge();
    if (!settled[vertex] && distances[vertex] < best) {
      best = distances[vertex];
      selected = vertex;
    }
  }
  return selected === -1 ? undefined : { vertex: selected, distance: best };
}

function buildAdjacency({ vertices, edges }: Graph, charge: Charge) {
  charge(vertices);
  const outgoing: Edge[][] = Array.from({ length: vertices }, () => []);
  for (const edge of edges) {
    charge();
    outgoing[edge[0]].push(edge);
  }
  return outgoing;
}

function recoverRoute(predecessor: number[], target: number, charge: Charge) {
  const route: number[] = [];
  for (let cursor = target; cursor !== -1; cursor = predecessor[cursor]) {
    charge();
    route.push(cursor);
  }
  return route.reverse();
}

function solveGraph(graph: Graph, policy: string, charge: Charge): Answer {
  const { vertices, source, target } = graph;
  if (source === target) {
    charge();
    return { distance: 0, route: [source] };
  }
  const outgoing = buildAdjacency(graph, charge);
  charge(vertices);
  const distances: number[] = Array(vertices).fill(Infinity);
  const predecessor: number[] = Array(vertices).fill(-1);
  const settled: boolean[] = Array(vertices).fill(false);
  const heap = policy === "scan-dijkstra" ? undefined : new MinHeap(charge, policy === "heap-dijkstra-high-tie");
  const take = heap ? () => heap.take() : () => selectLinear(distances, settled, charge);
  distances[source] = 0;
  heap?.add({ vertex: source, distance: 0 });
  while (true) {
    const entry = take();
    if (!entry) return { distance: null };
    const { vertex, distance } = entry;
    if (settled[vertex] || distance !== distances[vertex]) continue;
    charge();
    settled[vertex] = true;
    if (vertex === target) return { distance, route: recoverRoute(predecessor, target, charge) };
    for (const [, next, weight] of outgoing[vertex]) {
      charge();
      const candidate = distance + weight;
      if (candidate >= distances[next]) continue;
      distances[next] = candidate;
      predecessor[next] = vertex;
      heap?.add({ vertex: next, distance: candidate });
    }
  }
}

function uniformWeight(edges: Edge[], charge?: Charge) {
  charge?.();
  const weight = edges[0]?.[2];
  for (let index = 1; index < edges.length; index++) {
    charge?.();
    if (edges[index][2] !== weight) return undefined;
  }
  return weight;
}

function solveUniform(graph: Graph, weight: number, charge: Charge): Answer {
  const { vertices, source, target } = graph;
  const outgoing = buildAdjacency(graph, charge);
  charge(vertices);
  const hops: number[] = Array(vertices).fill(-1);
  const predecessor: number[] = Array(vertices).fill(-1);
  charge();
  const queue = [source];
  hops[source] = 0;
  for (let head = 0; ; head++) {
    charge();
    const vertex = queue[head];
    if (vertex === undefined) return { distance: null };
    charge();
    // With a single nonnegative edge weight, minimizing hops also minimizes distance.
    if (vertex === target) return { distance: hops[vertex] * weight, route: recoverRoute(predecessor, target, charge) };
    for (const [, next] of outgoing[vertex]) {
      charge();
      if (hops[next] !== -1) continue;
      hops[next] = hops[vertex] + 1;
      predecessor[next] = vertex;
      charge();
      queue.push(next);
    }
  }
}

function bellmanFord({ vertices, source, target, edges }: Graph) {
  let distances: number[] = Array(vertices).fill(Infinity);
  distances[source] = 0;
  for (let round = 1; round < vertices; round++) {
    const next = distances.slice();
    let changed = false;
    for (const [from, to, weight] of edges) {
      const candidate = distances[from] + weight;
      if (candidate < next[to]) {
        next[to] = candidate;
        changed = true;
      }
    }
    if (!changed) break;
    distances = next;
  }
  return distances[target] === Infinity ? null : distances[target];
}

function witnessWeight({ vertices, source, target, edges }: Graph, route: unknown) {
  if (!Array.isArray(route) || route.length < 1 || route.length > vertices || route[0] !== source ||
      route.at(-1) !== target || new Set(route).size !== route.length ||
      route.some((vertex) => !integer(vertex, 0, vertices - 1))) return Infinity;
  let weight = 0;
  for (let index = 1; index < route.length; index++) {
    let best = Infinity;
    for (const [from, to, cost] of edges) {
      if (from === route[index - 1] && to === route[index]) best = Math.min(best, cost);
    }
    weight += best;
  }
  return weight;
}

export function preparePath(input: unknown, version: 1 | 2 = 1): ReasoningProblem {
  const original = parseGraph(input);
  const graph = normalize(original);
  const policies = version === 2 ? policiesV2 : policiesV1;
  let expected: number | null | undefined;
  return {
    key: JSON.stringify(graph),
    policies,
    ...(version === 2 ? { traits: uniformWeight(graph.edges) === undefined ? [] : ["uniform-weight"] } : {}),
    solve(policy, budget) {
      if (!policies.some((available) => available === policy)) throw new Error("Unknown weighted path policy.");
      return withReasoningBudget(budget, (charge) => {
        if (version === 1) return solveGraph(graph, policy, charge);
        const weight = uniformWeight(graph.edges, charge);
        if (policy !== structuralPolicy) return solveGraph(graph, policy, charge);
        if (weight === undefined || graph.source === graph.target) return solveGraph(graph, policiesV1[0], charge);
        return solveUniform(graph, weight, charge);
      });
    },
    verify(answer) {
      if (!object(answer) || !Object.hasOwn(answer, "distance")) return false;
      if (expected === undefined) expected = bellmanFord(original);
      if (answer.distance !== expected) return false;
      if (expected === null) return Object.keys(answer).length === 1;
      return Object.keys(answer).length === 2 && Object.hasOwn(answer, "route") &&
        witnessWeight(original, answer.route) === expected;
    },
  };
}
