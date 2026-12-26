import { run } from "./cli";
import type { PluginDefinition, ToolsScopeProvider } from "@windline/sdk";
import { configExtension, startConfig } from "./config";
import { tools } from "./runs";

let state: { tools: ReturnType<typeof tools>; stopConfig: () => void } | undefined;

// Core binds method descriptors before init, so resolve the live provider on each call.
function bind<T extends object>(
  keys: readonly (keyof T & string)[],
  select: (ready: NonNullable<typeof state>) => T,
) {
  return Object.fromEntries(
    keys.map((key) => [
      key,
      (...args: unknown[]) => {
        if (!state) throw new Error("Search is unavailable.");
        const provider = select(state);
        return Reflect.apply(provider[key] as Function, provider, args);
      },
    ]),
  );
}

export default {
  run,
  config: configExtension,
  scopes: {
    "tools@1": bind<ToolsScopeProvider>(
      ["listTools", "getTool", "invokeTool", "cancelToolRun", "getToolRun", "listToolRuns"],
      (s) => s.tools.scope,
    ),
  },
  init(context) {
    state = { stopConfig: startConfig(context), tools: tools(context) };
  },
  async unload() {
    const ready = state;
    state = undefined;
    ready?.stopConfig();
    await ready?.tools.close();
  },
} satisfies PluginDefinition;
