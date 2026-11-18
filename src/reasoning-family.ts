export type ReasoningAttempt =
  | { status: "solved"; answer: unknown; work: number }
  | { status: "exhausted"; work: number };

export type ReasoningProblem = {
  key: string;
  policies: readonly string[];
  traits?: readonly string[];
  solve(policy: string, budget: number): ReasoningAttempt;
  verify(answer: unknown): boolean;
};

export type ReasoningCase = { id: string; problem: ReasoningProblem };

export function scoreReasoningCases(cases: readonly ReasoningCase[], policy: string, budget: number) {
  return cases.map(({ id, problem }) => {
    const result = problem.solve(policy, budget);
    return { id, ...result, verified: result.status === "solved" && problem.verify(result.answer) };
  });
}

class WorkBudgetReached extends Error {}

export function withReasoningBudget(budget: number, body: (charge: (units?: number) => void) => unknown): ReasoningAttempt {
  if (!Number.isSafeInteger(budget) || budget < 1) throw new RangeError("Invalid reasoning work budget.");
  let work = 0;
  try {
    const answer = body((units = 1) => {
      if (!Number.isSafeInteger(units) || units < 0) throw new RangeError("Invalid reasoning work charge.");
      if (units > budget - work) throw new WorkBudgetReached();
      work += units;
    });
    return { status: "solved", answer, work };
  } catch (error) {
    if (!(error instanceof WorkBudgetReached)) throw error;
    return { status: "exhausted", work: budget };
  }
}
