export const thumbnail = () => import("./render.js");
export const poster = () => import("./render.js").then((mod) => mod.ready);
