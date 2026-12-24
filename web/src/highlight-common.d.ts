import type { HLJSApi } from "highlight.js";

declare module "highlight.js/lib/common" {
  const hljs: HLJSApi;
  export default hljs;
}
