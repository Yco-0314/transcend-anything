export const loadTheme = (label = "主题 🎨") => ({ label, theme: import("./theme.js") });
export const loadByName = (name) => import(name);
