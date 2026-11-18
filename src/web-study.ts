const maxTraces = 128;
const maxTraceSteps = 128;
const maxSteps = 4096;
const maxStates = 512;
const maxButtons = 32;
const maxHistory = 4;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/u;

type Fields = Record<string, unknown>;
type Button = { label: string; enabled: boolean };
type View = { heading: string; status: string; buttons: Button[] };
type Step = { action: string; view: View };
type Trace = { id: string; steps: Step[] };
export type Study = { schemaVersion: 1; title: string; initial: View; traces: Trace[] };
type State = { view: View; transitions: Map<string, number> };
type Visit = { viewIndex: number; suffixes: string[] };

function fields(value: unknown, keys: string[], label: string): Fields {
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== keys.length
      || !keys.every((key) => Object.hasOwn(value, key))) throw new Error("Invalid web study " + label + ".");
  return value as Fields;
}

function text(value: unknown, max: number, label: string, empty = false) {
  if (typeof value !== "string" || (!empty && !value.trim()) || value.length > max || !value.isWellFormed()
      || /[\u0000-\u001f\u007f]/u.test(value)) throw new Error("Invalid web study " + label + ".");
  return value;
}

function nameText(value: unknown, max: number, label: string) {
  return text(value, max, label).trim().replace(/\s+/gu, " ");
}

function readView(value: unknown): View {
  const view = fields(value, ["heading", "status", "buttons"], "view");
  if (!Array.isArray(view.buttons) || view.buttons.length > maxButtons) throw new Error("Invalid web study buttons.");
  const buttons = view.buttons.map((value) => {
    const button = fields(value, ["label", "enabled"], "button");
    if (typeof button.enabled !== "boolean") throw new Error("Invalid web study button availability.");
    return { label: nameText(button.label, 256, "button label"), enabled: button.enabled };
  });
  if (new Set(buttons.map(({ label }) => label)).size !== buttons.length) throw new Error("Web study button labels must be unique in each view.");
  return { heading: nameText(view.heading, 256, "heading"), status: text(view.status, 8192, "status", true), buttons };
}

export function parseStudy(bytes: Buffer): Study {
  const value = fields(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    ["schemaVersion", "title", "initial", "traces"], "packet");
  if (value.schemaVersion !== 1 || !Array.isArray(value.traces) || value.traces.length > maxTraces) {
    throw new Error("Unsupported web study version or trace limit.");
  }
  const ids = new Set<string>();
  let totalSteps = 0;
  const traces = value.traces.map((entry) => {
    const { id, steps } = fields(entry, ["id", "steps"], "trace");
    if (typeof id !== "string" || !identifier.test(id) || ids.has(id) || !Array.isArray(steps)
        || steps.length === 0 || steps.length > maxTraceSteps) throw new Error("Invalid or repeated web study trace.");
    ids.add(id);
    totalSteps += steps.length;
    if (totalSteps > maxSteps) throw new Error("Web study step limit reached.");
    return { id, steps: steps.map((step) => {
      const { action, view } = fields(step, ["action", "view"], "step");
      return { action: nameText(action, 256, "action"), view: readView(view) };
    }) };
  });
  return { schemaVersion: 1, title: nameText(value.title, 256, "title"), initial: readView(value.initial), traces };
}

export const viewKey = (view: View) => JSON.stringify(view);

export function mergeStudies(parent: Study | undefined, update: Study): Study {
  if (!parent) return update;
  if (parent.title !== update.title || viewKey(parent.initial) !== viewKey(update.initial)) {
    throw new Error("The web study revision must have the same title and initial view as its parent.");
  }
  const traces = [...parent.traces, ...update.traces];
  if (traces.length > maxTraces || traces.reduce((count, trace) => count + trace.steps.length, 0) > maxSteps) {
    throw new Error("Web study revision exceeds the combined trace or step budget.");
  }
  if (new Set(traces.map(({ id }) => id)).size !== traces.length) throw new Error("A web study revision repeats a parent trace ID.");
  return { ...parent, traces };
}

function observations(study: Study) {
  const views: View[] = [];
  const viewIndexes = new Map<string, number>();
  const eventIndexes = new Map<string, number>();
  const edges: { from: Visit; to: Visit; action: string; traceId: string }[] = [];
  function visit(view: View, history: number[]): Visit {
    const key = viewKey(view);
    let viewIndex = viewIndexes.get(key);
    if (viewIndex === undefined) {
      if (views.length >= maxStates) throw new Error("Web study state limit reached.");
      viewIndex = views.length;
      views.push(view);
      viewIndexes.set(key, viewIndex);
    }
    const suffixes = [""];
    for (let depth = 1; depth <= maxHistory; depth++) suffixes.push(history.slice(-depth).join(","));
    return { viewIndex, suffixes };
  }
  const initial = visit(study.initial, []);
  for (const { id, steps } of study.traces) {
    let from = initial;
    let history: number[] = [];
    for (const { action, view } of steps) {
      if (!views[from.viewIndex].buttons.some(({ label, enabled }) => label === action && enabled)) {
        throw new Error(`Web study trace ${id} uses an unavailable action.`);
      }
      const eventKey = from.viewIndex + ":" + action;
      let event = eventIndexes.get(eventKey);
      if (event === undefined) {
        event = eventIndexes.size;
        eventIndexes.set(eventKey, event);
      }
      history = [...history, event].slice(-maxHistory);
      const to = visit(view, history);
      edges.push({ from, to, action, traceId: id });
      from = to;
    }
  }
  return { views, edges, initial };
}

function partition({ views, edges, initial }: ReturnType<typeof observations>, depths: number[]) {
  const states: State[] = [];
  const indexes = views.map(() => new Map<string, number>());
  const conflicts = new Map<number, string>();
  function add({ viewIndex, suffixes }: Visit) {
    const key = suffixes[depths[viewIndex]];
    const index = indexes[viewIndex];
    const previous = index.get(key);
    if (previous !== undefined) return previous;
    if (states.length >= maxStates) throw new Error("Web study state limit reached.");
    const next = states.length;
    index.set(key, next);
    states.push({ view: views[viewIndex], transitions: new Map() });
    return next;
  }
  add(initial);
  for (const { from, to, action, traceId } of edges) {
    const state = states[add(from)];
    const next = add(to);
    const previous = state.transitions.get(action);
    if (previous === undefined) state.transitions.set(action, next);
    else if (previous !== next) conflicts.set(from.viewIndex, traceId);
  }
  return { states, conflicts };
}

export function studyMachine(study: Study) {
  const observed = observations(study);
  const depths = observed.views.map(() => 0);
  let model = partition(observed, depths);
  while (model.conflicts.size > 0) {
    // Splitting a destination can expose a conflict in a predecessor. Refine only conflicting views.
    for (const [viewIndex, traceId] of model.conflicts) {
      if (depths[viewIndex] === maxHistory) {
        throw new Error(`Web study trace ${traceId} conflicts with observed behavior within the ${maxHistory}-event history budget.`);
      }
      depths[viewIndex]++;
    }
    model = partition(observed, depths);
  }
  const { states } = model;
  let observedTransitions = 0;
  let unobservedTransitions = 0;
  for (const { view, transitions } of states) {
    observedTransitions += transitions.size;
    unobservedTransitions += view.buttons.filter(({ enabled }) => enabled).length - transitions.size;
  }
  const maxEvents = Math.max(...depths);
  const history = maxEvents ? { maxEvents, refinedViews: depths.filter((depth) => depth > 0).length } : null;
  return { states, history, coverage: { states: states.length, observedTransitions, unobservedTransitions, traces: study.traces.length } };
}

export function checkStudy(study: Study, states: State[], expected: Study) {
  const traceKey = ({ steps }: Trace) => JSON.stringify(steps.map(({ action }) => action));
  const trainingKeys = new Set(study.traces.map(traceKey));
  const initialMatches = study.title === expected.title && viewKey(study.initial) === viewKey(expected.initial);
  return expected.traces.map((trace) => {
    const result = { id: trace.id, reusedStudySequence: trainingKeys.has(traceKey(trace)), matchedSteps: 0, totalSteps: trace.steps.length };
    if (!initialMatches) return { ...result, outcome: "mismatch", firstDifference: 0 };
    let current = 0;
    for (const { action, view } of trace.steps) {
      const next = states[current].transitions.get(action);
      if (next === undefined) return { ...result, outcome: "unobserved", firstDifference: result.matchedSteps + 1 };
      if (viewKey(states[next].view) !== viewKey(view)) {
        return { ...result, outcome: "mismatch", firstDifference: result.matchedSteps + 1 };
      }
      current = next;
      result.matchedSteps++;
    }
    return { ...result, outcome: "matched", firstDifference: null };
  });
}
