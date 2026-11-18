type Binary = "and" | "or" | "xor";
export type Expression = boolean | string | ["not", Expression] | [Binary, Expression, Expression];
export type ExpressionCost = { operators: number; depth: number };
type MeasuredExpression = ExpressionCost & { expression: Expression };
type Input = [name: string, mask: number];
type Decision = { variable: string; low: number; high: number };

const falseEdge = 1;
const trueEdge = -falseEdge;

function leaf(expression: boolean | string): MeasuredExpression {
  return { expression, operators: 0, depth: 0 };
}

function negate(value: MeasuredExpression): MeasuredExpression {
  return { expression: ["not", value.expression], operators: value.operators + 1, depth: value.depth + 1 };
}

function gate(op: Binary, a: MeasuredExpression, b: MeasuredExpression): MeasuredExpression {
  return { expression: [op, a.expression, b.expression], operators: 1 + a.operators + b.operators,
    depth: 1 + Math.max(a.depth, b.depth) };
}

function synthesizeOrder(behavior: boolean[], order: Input[], limit: ExpressionCost): MeasuredExpression | undefined {
  const nodes = new Map<number, Decision>();
  const unique = new Map<string, number>();

  function build(index: number, assignment: number): number {
    if (index === order.length) return behavior[assignment] ? trueEdge : falseEdge;
    const [variable, mask] = order[index];
    const low = build(index + 1, assignment);
    const high = build(index + 1, assignment | mask);
    if (low === high) return low;

    // Normalize the low edge so a function and its complement share a node.
    const sign = low < 0 ? -1 : 1;
    const key = `${mask}:${sign * low}:${sign * high}`;
    let edge = unique.get(key);
    if (edge === undefined) {
      edge = nodes.size + 2;
      nodes.set(edge, { variable, low: sign * low, high: sign * high });
      unique.set(key, edge);
    }
    return sign * edge;
  }

  const memo = new Map<number, MeasuredExpression | undefined>([[falseEdge, leaf(false)], [trueEdge, leaf(true)]]);
  function render(edge: number): MeasuredExpression | undefined {
    if (memo.has(edge)) return memo.get(edge);
    const sign = edge < 0 ? -1 : 1;
    const node = nodes.get(sign * edge);
    const value = renderDecision(leaf(node.variable), sign * node.low, sign * node.high);
    // Every enclosing gate increases both costs, even when this subexpression is shared.
    const bounded = value && value.operators < limit.operators && value.depth <= limit.depth ? value : undefined;
    memo.set(edge, bounded);
    return bounded;
  }

  function renderDecision(select: MeasuredExpression, lowEdge: number, highEdge: number): MeasuredExpression | undefined {
    if (lowEdge === falseEdge && highEdge === trueEdge) return select;
    if (lowEdge === trueEdge && highEdge === falseEdge) return negate(select);
    const low = render(lowEdge);
    if (!low) return;
    if (lowEdge === -highEdge) return gate("xor", select, low);
    const high = render(highEdge);
    if (!high) return;
    if (lowEdge === falseEdge) return gate("and", select, high);
    if (highEdge === falseEdge) return gate("and", negate(select), low);
    if (lowEdge === trueEdge) return gate("or", negate(select), high);
    if (highEdge === trueEdge) return gate("or", select, low);

    // The XOR mux saves one gate when both choices are input leaves.
    if (low.operators === 0 && high.operators === 0) return gate("xor", low, gate("and", select, gate("xor", low, high)));
    return gate("or", gate("and", negate(select), low), gate("and", select, high));
  }

  return render(build(0, 0));
}

/** Search bounded deterministic variable orders using only the evaluated baseline. */
export function synthesizeShannon(behavior: boolean[], bits: Map<string, number>, limit: ExpressionCost): Expression | undefined {
  if (limit.operators === 0) return;
  // An input is essential exactly when flipping its bit changes at least one cofactor.
  const support = [...bits].filter(([, mask]) => behavior.some((value, index) =>
    !(index & mask) && value !== behavior[index | mask]));
  const minimumOperators = Math.max(0, support.length - 1);
  if (limit.operators <= minimumOperators) return;

  // Try the declared order, each remaining input as the first decision, and the reverse order.
  const orders = [support, ...support.slice(1).map((entry, index) =>
    [entry, ...support.slice(0, index + 1), ...support.slice(index + 2)])];
  if (support.length > 2) orders.push([...support].reverse());

  let best: MeasuredExpression | undefined;
  for (const order of orders) {
    const found = synthesizeOrder(behavior, order, { operators: best?.operators ?? limit.operators, depth: limit.depth });
    if (found) best = found;
    // A tree with k distinct essential leaves requires at least k - 1 binary gates.
    if (best?.operators === minimumOperators) break;
  }
  return best?.expression;
}
