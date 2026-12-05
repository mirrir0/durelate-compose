import type { GraphObject } from "./graph-do.ts";

export interface Env {
  GRAPH: DurableObjectNamespace<GraphObject>;
  ADMIN_TOKEN: string;
  MAX_ROWS?: string;
}
