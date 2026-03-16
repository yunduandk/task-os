import type { ResolvedTaskOsBridgeConfig } from "./types.js";

type ResolvedDispatchProfile = {
  provider: string;
  model: string;
};

function includesAny(haystack: string, needles: string[]): boolean {
  return needles.some((needle) => haystack.includes(needle));
}

export function resolveDispatchProfile(config: ResolvedTaskOsBridgeConfig): ResolvedDispatchProfile {
  const provider = (config.agentProvider ?? "").trim().toLowerCase();
  const model = (config.agentModel ?? "").trim().toLowerCase();

  if (!config.enforceToolSchemaPreflight) {
    return {
      provider: provider || "unknown",
      model: model || "unknown"
    };
  }

  if (!provider) {
    throw new Error(
      "dispatch preflight rejected: missing config.agentProvider (must be a tools-schema compatible provider)."
    );
  }
  if (!model) {
    throw new Error(
      "dispatch preflight rejected: missing config.agentModel (must be a tools-schema compatible model)."
    );
  }

  const allowedProviders = config.compatibleToolSchemaProviders.map((entry) => entry.trim().toLowerCase()).filter(Boolean);
  const allowedModelHints = config.compatibleToolSchemaModelHints.map((entry) => entry.trim().toLowerCase()).filter(Boolean);

  if (allowedProviders.length > 0 && !includesAny(provider, allowedProviders)) {
    throw new Error(
      `dispatch preflight rejected: provider "${config.agentProvider}" is not in compatibleToolSchemaProviders=[${allowedProviders.join(", ")}].`
    );
  }
  if (allowedModelHints.length > 0 && !includesAny(model, allowedModelHints)) {
    throw new Error(
      `dispatch preflight rejected: model "${config.agentModel}" does not match compatibleToolSchemaModelHints=[${allowedModelHints.join(", ")}].`
    );
  }

  return { provider, model };
}
