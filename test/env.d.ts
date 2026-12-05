/// <reference types="@cloudflare/vitest-plugin/types" />

import type { Env as GraphEnv } from "../src/env.ts";

declare global {
  namespace Cloudflare {
    interface Env extends GraphEnv {}
  }
}
