function sanitizePackMap(value = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }

  return Object.fromEntries(
    Object.entries(value)
      .map(([key, entry]) => [String(key || "").trim(), String(entry || "").trim()])
      .filter(([key, entry]) => key && entry)
  );
}
function deriveLegacyEditorialPacks(rawValue = {}) {
  if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
    return {};
  }

  return sanitizePackMap(
    Object.fromEntries(
      Object.entries(rawValue).filter(([key, value]) => typeof value === "string" && !["editorial","marketsignals"].includes(key.toLowerCase()))
    )
  );
}


export function normalizeNewsQueryPacks(rawValue = {}, {defaultEditorialPacks={}}={}) {
  const editorial = {
    ...sanitizePackMap(defaultEditorialPacks),
    ...deriveLegacyEditorialPacks(rawValue),
    ...sanitizePackMap(rawValue?.editorial)
  };
  return {editorial, flattened: {...editorial}};
}
