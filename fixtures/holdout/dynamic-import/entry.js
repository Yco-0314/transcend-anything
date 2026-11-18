const name = process.argv[2];
export const load = () => import(name);
