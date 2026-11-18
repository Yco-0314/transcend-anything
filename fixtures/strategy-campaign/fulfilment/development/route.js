export function dispatch(zone) {
  if (zone > 10) return import("./dispatch.js");
  return import("./dispatch.js").then(({ready}) => ready);
}
