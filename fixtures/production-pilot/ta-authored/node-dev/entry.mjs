export async function localHostName() {
  const { hostname } = await import("node:os");
  return hostname();
}
