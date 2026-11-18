import { swatch } from "./palette.js";

export { accent as brandAccent } from "./palette.js";

export async function preview(themeFile) {
  const defaults = await import("./theme-defaults.js");
  const theme = themeFile ? await import(themeFile) : defaults;
  return swatch(theme.color);
}
