export const currency = "¥ 🪙"; const vendor = "東京";
export async function begin() {
  return (await import("./terminal.js")).ready;
}
