import type { OpenCodeBridge } from "../src/types";

declare global {
  interface Window {
    opencode: OpenCodeBridge;
  }
}

export {};
