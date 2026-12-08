// TS7 enables the strict TS2882 check for side-effect CSS imports; this app has
// no vite installed, so it cannot reuse the vite/client declarations. Declare
// CSS modules as any here instead.
declare module "*.css";
