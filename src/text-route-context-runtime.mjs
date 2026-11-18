// Appended to the frozen text runtime only for context-enabled artifacts.
export function makeContextRouter(textRoute, contextRoutes, validateText) {
  const known = new Map(contextRoutes);
  return function route(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Expected a routing ticket.");
    if (!Object.hasOwn(input, "context")) return textRoute(input);
    const { context, ...ticket } = input;
    if (typeof context !== "string" || !context.isWellFormed() || !context.trim() || Buffer.byteLength(context) > 256) {
      throw new Error("Expected a nonempty routing context.");
    }
    const queue = known.get(context);
    if (queue === undefined) return textRoute(ticket);
    validateText(ticket);
    return { queue };
  };
}
