import { SECRET_MAX_VALUE_BYTES, type CliChoice, type CliDocSpec, type ConfigPatch, type PluginRunInvocation } from "@windline/sdk";
import { defaults, localSecretProvider } from "./config";
import { provider } from "./provider";

const command = `windline plugin search-${provider.id}`;
const doc: CliDocSpec = {
  title: `${provider.label} Search`,
  command,
  sections: [{ title: "Configuration", commands: [{
    name: "setup",
    hint: "Set up credentials and search defaults",
    examples: [`${command} setup`],
    tip: "Setup requires an interactive terminal.",
  }] }],
};

type SetupInvocation = PluginRunInvocation & {
  readonly setupConfig?: { patch(input: ConfigPatch): Promise<void> };
};

const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
const secretReference = /^secret:[^:\s]+(?::[^:\s]+)?$/;

export async function run({ args: input, cli, context, token, userId, setupConfig }: SetupInvocation) {
  if (!cli) throw new Error(`Update Windline Core to use ${provider.label} setup.`);
  const { io, prompts } = cli;
  let reference: string | undefined;
  let apiKey: string | undefined;
  try {
    const help = cli.parseHelpTopic(input, doc);
    if (help || (!input.length && !cli.interactive)) {
      const message = cli.renderHelp(doc, help);
      if (!message) return cli.printUsageError("Unknown help topic.", doc);
      io.out(message);
      return 0;
    }
    if (userId !== "root") throw new Error("Run setup from the local Windline CLI.");
    const args = input.length ? input : await cli.browseMenu(doc);
    if (!args) return 0;
    if (args[0] !== "setup") return cli.printUsageError("Choose setup.", doc);
    if (args.length !== 1 || !cli.interactive)
      return cli.printUsageError("Run setup in a terminal without arguments.", doc, ["setup"]);

    const current = await context.config.describe(token, context.name);
    if (!current.writable) throw new Error("Windline denied permission to edit search settings.");
    const { apiKeyEnv, apiKeySecret } = context.config.get();
    const env = typeof apiKeyEnv === "string" ? apiKeyEnv : provider.keyEnv;
    io.out(`The environment variable for this plugin is ${cli.terminalLine(env)}.`);
    if (apiKeySecret) io.out("A configured Windline secret reference takes priority over the environment.");
    io.out("A saved Tavily key takes priority over both the secret reference and the environment.");
    const providers = context.scopes.providers("secret@1");
    const canStore = context.cliInvocation && providers.length === 1 && providers[0] === localSecretProvider &&
      current.actions?.some(action => action.id === "set-api-key" && !action.disabled);
    const sources: CliChoice[] = [{ value: "keep", label: "Keep the current credential source" }];
    if (setupConfig) sources.push({ value: "env", label: "Use an environment variable" });
    if (setupConfig && providers.length) sources.push({ value: "reference", label: "Use an existing Windline secret reference" });
    if (canStore) sources.push({ value: "store", label: "Save or replace a key in Windline Local Secrets" });
    if (!setupConfig) {
      io.out("Update Windline Core to edit file-only credential settings here.");
      io.out(`You can also set apiKeyEnv or apiKeySecret under [${context.name}] in config.toml.`);
    }
    const source = sources.length === 1 ? "keep" : await prompts.select("API key source", sources);
    if (source === "env" || source === "reference")
      io.out("To switch from a saved Tavily key to a fallback, clear the saved key in the config UI.");
    let changedEnv: string | undefined;
    if (source === "env") {
      const selected = await prompts.text("Name of the environment variable containing the key", {
        defaultValue: env,
        allowEmpty: true,
        validate: value => value && !envName.test(value) ? "Enter an environment variable name." : undefined,
      }) || env;
      if (selected !== env) changedEnv = selected;
      io.out(`Set ${cli.terminalLine(selected)} in the Windline service environment and restart the service.`);
    } else if (source === "reference") {
      reference = (await prompts.password("Windline secret reference (secret:<id>:<provider>)", {
        validate(value) {
          const ref = value.trim();
          if (!secretReference.test(ref)) return "Enter a Windline secret reference.";
          const backend = ref.split(":")[2];
          if (backend && !providers.includes(backend)) return "Choose an installed provider: " + providers.join(", ") + ".";
          if (!backend && providers.length > 1) return "Include the provider name in the reference.";
        },
      })).trim();
      io.out("The plugin needs read access to the referenced secret.");
    } else if (source === "keep" && !apiKeySecret) {
      io.out(`Set ${cli.terminalLine(env)} in the Windline service environment and restart the service.`);
    }
    if (providers.some(name => name !== localSecretProvider))
      io.out("Use the config UI to store a key when another secret provider is active.");
    else if (!canStore) io.out("To store a key here, give the plugin read, list and write access to its secrets in Windline Local Secrets.");

    const oldMode = String(current.values.mode ?? defaults.mode);
    const oldCount = Number(current.values.numResults ?? defaults.numResults);
    const mode = await prompts.select("Default search mode", [
      { value: oldMode, label: `Keep ${oldMode}` },
      ...provider.modes.filter(value => value !== oldMode).map(value => ({ value })),
    ]);
    const count = await prompts.text("Default search result count", {
      defaultValue: String(oldCount),
      allowEmpty: true,
      validate(value) {
        if (value && (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > provider.maxResults))
          return `Enter a whole number from 1 to ${provider.maxResults}.`;
      },
    });
    const numResults = count ? Number(count) : oldCount;
    const changeReference = reference === apiKeySecret ? undefined : reference;
    const clearReference = source === "env" && apiKeySecret !== undefined;
    const patch: ConfigPatch = {
      ...(mode !== oldMode && { mode }),
      ...(numResults !== oldCount && { numResults }),
      ...(changedEnv !== undefined && { apiKeyEnv: changedEnv }),
      ...(changeReference !== undefined && { apiKeySecret: changeReference }),
      ...(clearReference && { apiKeySecret: null }),
    };
    const store = source === "store";
    if (!Object.keys(patch).length && !store) {
      io.out("No changes to save.");
      return 0;
    }
    if (mode !== oldMode || numResults !== oldCount)
      io.out(`Search defaults will change from ${oldMode} with ${oldCount} results to ${mode} with ${numResults} results.`);
    if (changeReference) io.out("Configure the selected Windline secret reference as the fallback.");
    if (changedEnv || clearReference)
      io.out(`Configure ${cli.terminalLine(changedEnv ?? env)} as the fallback${clearReference ? " and remove the configured secret reference" : ""}.`);
    if (store) {
      io.out("Save or replace the key in Windline Local Secrets.");
      io.out("Storage protection depends on the active Local Secrets backend. The default is plaintext SQLite. Run windline plugin localsecret status to check.");
    }
    if (!await prompts.confirm("Save these changes?", false)) {
      io.out("Setup cancelled.");
      return 0;
    }
    if (store) {
      apiKey = (await prompts.password(`${provider.label} API key`, {
        validate: value => value.trim() && !/[\r\n]/.test(value) &&
          new TextEncoder().encode(value.trim()).byteLength <= SECRET_MAX_VALUE_BYTES
          ? undefined : "Enter a nonempty API key on one line within the secret provider's size limit.",
      })).trim();
      const saved = await context.config.action(token, context.name, current.revision, "set-api-key", { apiKey }, true);
      if (Object.keys(patch).length) {
        try {
          await context.config.patch(token, context.name, saved.revision, patch);
        } catch (error) {
          io.err("Key stored. Rerun setup to finish applying the search defaults.");
          throw error;
        }
      }
    } else if (changedEnv || clearReference || changeReference) {
      if (!setupConfig) throw new Error("Update Windline Core to save credential settings.");
      await setupConfig.patch(patch);
    } else {
      await context.config.patch(token, context.name, current.revision, patch);
    }
    io.out("Setup saved.");
    if (changedEnv || clearReference || changeReference)
      io.out("Restart Windline to apply changes to the configured credential source.");
    return 0;
  } catch (error) {
    return cli.printError(error, { redact: [apiKey, reference].filter(value => value !== undefined) });
  }
}
