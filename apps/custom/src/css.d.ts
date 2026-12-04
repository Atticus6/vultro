// TS7 对 CSS 副作用导入启用 TS2882 严格检查；本应用没有安装 vite，
// 无法复用 vite/client 的声明，这里显式声明 CSS 模块为任意类型。
declare module "*.css";
