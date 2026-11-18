const note = "é😊";
export async function inspect(path) {
  await import("./value.js");
  await import("./value.js");
  await import(path);
  return note;
}
