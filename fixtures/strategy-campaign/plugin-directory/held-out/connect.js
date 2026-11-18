export async function connect(runtimeKey) {
  const target = runtimeKey.trim();
  return import(target);
}
