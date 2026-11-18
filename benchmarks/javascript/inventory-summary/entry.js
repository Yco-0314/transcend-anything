import { countItems } from "./counts.js";

const heading = "库存 📦";

export {
  label as inventoryLabel,
  unit as inventoryUnit,
} from "./counts.js";

export async function inventorySummary(kind) {
  const defaults = await import(
    "./status.js"
  );
  const overrides = await import(`./overrides/${kind}.js`);
  return `${heading} ${countItems(overrides.items ?? defaults.items)}`;
}
