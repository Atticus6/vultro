declare module "*.wasm?module" {
  const wasmModule: WebAssembly.Module;
  export default wasmModule;
}

declare module "./quickjs.wasm?module" {
  const wasmModule: WebAssembly.Module;
  export default wasmModule;
}
