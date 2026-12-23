// SystemOne is the wire format for the Decision option on a model card.
export function isDecisionModel(provider, id, metadata = {}) {
  if (provider.id === "official") return false;
  if (provider.wireApi === "systemone" || /(?:^|\/)(?:bocha-)?jev-(?:v\d+|latest)$/i.test(id.trim()))
    return true;
  const types = [metadata.protocol, metadata.wireApi, metadata.type, metadata.model_type];
  if (types.some(type => typeof type === "string" && /^(?:decision|systemone)$/i.test(type))) return true;
  return Array.isArray(metadata.endpoints) && metadata.endpoints.some(endpoint =>
    typeof endpoint === "string" && /(?:^|\/)systemone\/?$/i.test(endpoint));
}

export function decisionProbe(model) {
  return {
    model,
    state: "A square has four sides.",
    questions: { shape: { type: "noul", instructions: "Does the state say a square has four sides?" } },
  };
}

export function validDecisionProbe(value) {
  const probability = value?.answers?.shape?.noul;
  return !value?.error && Number.isFinite(probability) && probability >= 0 && probability <= 1;
}
