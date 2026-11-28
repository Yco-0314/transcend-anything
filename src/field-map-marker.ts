// For each pair of maps, at least one output must differ. Each such output
// is an equation x[left] XOR x[right] = parity. The last coordinate is zero.
type Rule = {input: string | null; inverted: boolean};
type Equation = {left: number; right: number; parity: number};

class Parities {
  links: Int16Array;
  sizes: Uint16Array;

  constructor(width: number, parent?: Parities) {
    this.links = parent ? parent.links.slice() : Int16Array.from({length:width}, (_,i)=>2*i);
    this.sizes = parent ? parent.sizes.slice() : new Uint16Array(width).fill(1);
  }

  // Return twice the representative plus the coordinate's parity relative to it.
  root(at: number) {
    let parity = 0;
    while (this.links[at] >> 1 !== at) {
      parity ^= this.links[at] & 1;
      at = this.links[at] >> 1;
    }
    return 2 * at + parity;
  }

  withEquation({left,right,parity}: Equation) {
    const next = new Parities(this.links.length,this);
    const a = this.root(left), b = this.root(right);
    let from = a >> 1, to = b >> 1;
    if (this.sizes[from] > this.sizes[to]) [from,to] = [to,from];
    next.links[from] = 2 * to + ((a ^ b ^ parity) & 1);
    next.sizes[to] += next.sizes[from];
    return next;
  }

  assignment(constant: number) {
    const zero = this.root(constant);
    return Array.from({length:constant}, (_,i) => {
      const r = this.root(i);
      return (r ^ ((r >> 1) === (zero >> 1) ? zero : 0)) & 1;
    }).join("");
  }
}

function clausesFor(inputs: string[], models: Rule[][]) {
  const index = new Map(inputs.map((name,at)=>[name,at]));
  const literals = models.map(row=>row.map(rule=>({
    at:rule.input === null ? inputs.length : index.get(rule.input)!, inverted:rule.inverted})));
  const clauses: Equation[][] = [];
  for (let i = 0; i < models.length; i++) {
    pair: for (let j = 0; j < i; j++) {
      const alternatives = new Map<number,Equation>();
      for (const [k,a] of literals[i].entries()) {
        const b = literals[j][k];
        const parity = Number(a.inverted === b.inverted);
        if (a.at === b.at) {
          if (parity === 0) continue pair;
          continue;
        }
        const left = Math.min(a.at,b.at), right = Math.max(a.at,b.at);
        const key = left * (inputs.length + 1) + right;
        const prior = alternatives.get(key);
        if (prior && prior.parity !== parity) continue pair;
        alternatives.set(key,{left,right,parity});
      }
      clauses.push([...alternatives.values()]);
    }
  }
  return clauses;
}

export function findSeparatingMarker(inputs: string[], models: Rule[][], limit = 2_000_000) {
  let equationChecks = 0;
  const result = (status: "found" | "impossible" | "search-limit" | "unneeded", input: string | null = null) =>
    ({status,input,equationChecks});
  if (models.length <= 1) return result("unneeded");
  if (Math.ceil(Math.log2(models.length)) > models[0].length) return result("impossible");
  const clauses = clausesFor(inputs,models);

  function solve(known: Parities): string | false | undefined {
    let choice: Equation[] | undefined;
    for (const clause of clauses) {
      const unresolved: Equation[] = [];
      let satisfied = false;
      for (const equation of clause) {
        if (equationChecks >= limit) return undefined;
        equationChecks++;
        const a = known.root(equation.left), b = known.root(equation.right);
        if ((a >> 1) !== (b >> 1)) unresolved.push(equation);
        else if (((a ^ b) & 1) === equation.parity) { satisfied = true; break; }
      }
      if (satisfied) continue;
      if (!unresolved.length) return false;
      if (!choice || unresolved.length < choice.length) choice = unresolved;
    }
    if (!choice) return known.assignment(inputs.length);
    // Any solution satisfies at least one alternative in this pair's clause.
    // Each branch fixes a previously unresolved relation between two components.
    for (const equation of choice) {
      const child = solve(known.withEquation(equation));
      if (child !== false) return child;
    }
    return false;
  }

  const answer = solve(new Parities(inputs.length + 1));
  if (answer === undefined) return result("search-limit");
  return answer === false ? result("impossible") : result("found",answer);
}
