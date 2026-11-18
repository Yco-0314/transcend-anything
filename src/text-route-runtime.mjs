// This module also forms the fixed executable part of exported routing artifacts.
export function textWords(text) {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
}

export function textFeatures(text, topic) {
  const features = textWords(text).map((word) => "w:" + word);
  if (topic !== undefined) features.push("t:" + topic);
  return features;
}

function validateTicket(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)
        || Object.keys(input).some((field) => field !== "topic" && field !== "text")
        || typeof input.text !== "string" || !input.text.isWellFormed() || !input.text.trim() || Buffer.byteLength(input.text) > 4096
        || (Object.hasOwn(input, "topic") && (typeof input.topic !== "string" || !input.topic.isWellFormed()
          || !input.topic.trim() || Buffer.byteLength(input.topic) > 256))) throw new Error("Expected a title and optional topic.");
}

export function makeTopicRouter(topics, fallback) {
  const byTopic = new Map(topics);
  return function route(input) {
    validateTicket(input);
    return { queue: byTopic.get(input.topic ?? null) ?? fallback };
  };
}

export function makeTextRouter(classes) {
  const vocabulary = new Set();
  const queues = classes.map(({ queue, documents, total, terms }) => {
    for (const [term] of terms) vocabulary.add(term);
    return { queue, prior: Math.log(documents + 1), total, counts: new Map(terms) };
  });
  return function route(input) {
    validateTicket(input);
    const terms = textFeatures(input.text, input.topic).filter((word) => vocabulary.has(word)).sort();
    let bestScore = -Infinity;
    let selected;
    for (const { queue, prior, total, counts } of queues) {
      let score = prior;
      const divisor = Math.log(total + vocabulary.size);
      for (const term of terms) score += Math.log((counts.get(term) ?? 0) + 1) - divisor;
      if (score > bestScore) {
        bestScore = score;
        selected = queue;
      }
    }
    return { queue: selected };
  };
}
