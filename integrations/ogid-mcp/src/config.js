import { captureBuildIdentity } from "../../../backend/utils/buildIdentity.js";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { readFileSync, statSync } from "node:fs";

export const VERSION = "0.4.5";
export const ADAPTER_BUILD = captureBuildIdentity("adapter", VERSION);
// Compare the two startup snapshots. A matching checkout is not attestation.
export function compareBuilds(backend,adapter=ADAPTER_BUILD) {
  function same(a,b){return a&&b?a===b:null;}
  const revision=same(adapter.checkoutCommitAtStart,backend?.checkoutCommitAtStart);
  const contract=same(adapter.release?.contractHash,backend?.release?.contractHash);
  const status=revision===false||contract===false?'mismatch':
    revision&&contract&&adapter.dirty===false&&backend.dirty===false?'aligned':'unknown';
  return {status,revision,contract};
}
export function buildWarnings(backend){
  return compareBuilds(backend).status==='mismatch'
    ?['El adaptador MCP y OGID cargaron revisiones o contratos distintos. Revisa los filtros y reinicia el componente desactualizado.']:[];
}
export const REPO_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
export const allowsResearchOperation = config => config.researchScope === "all";

function boundedInteger(value, fallback, min, max) {
  if (value === undefined) return fallback;
  if (!/^\d+$/.test(value) || Number(value) < min || Number(value) > max) {
    throw new Error("Configuración numérica MCP fuera de rango.");
  }
  return Number(value);
}

export function loadConfig(env = process.env) {
  if (env.NODE_TLS_REJECT_UNAUTHORIZED === "0") {
    throw new Error("El adaptador exige validación TLS.");
  }
  const url = new URL(env.OGID_BASE_URL || "http://127.0.0.1:3000");
  // Literales IP: evita resolución DNS, rebinding y direcciones no locales.
  if (!['http:', 'https:'].includes(url.protocol) || !['127.0.0.1', '[::1]'].includes(url.hostname)
      || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("OGID_BASE_URL debe ser un origen loopback literal sin credenciales, ruta ni parámetros.");
  }
  const profile = env.OGID_PROFILE || "research";
  const researchScope = env.OGID_RESEARCH_SCOPE || "all";
  if (researchScope !== "all")
    throw new Error("Alcance research MCP inválido.");
  if (!["research", "operator"].includes(profile)) throw new Error("Perfil o autorización MCP inválidos.");
  let operatorCredential = null;
  if (profile === "operator") {
    const file = env.OGID_OPERATOR_CREDENTIAL_FILE;
    if (!file) throw new Error("El perfil operador requiere un archivo privado de credenciales.");
    const stat = statSync(file);
    if (!stat.isFile() || (stat.mode & 0o077) || stat.size > 16384) throw new Error("Credencial MCP no privada o fuera de rango.");
    const value = JSON.parse(readFileSync(file, "utf8"));
    if (!/^[A-Za-z0-9_-]{32,256}$/.test(value.token || "") || !Array.isArray(value.scopes) || value.scopes.some(scope => typeof scope !== "string")) throw new Error("Credencial MCP sin permisos válidos.");
    operatorCredential = Object.freeze({ token: value.token, scopes: Object.freeze(value.scopes) });
  }
  let commit = null;
  try {
    const head = execFileSync("git", ["rev-parse", "--verify", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 1000 }).trim();
    if (/^[a-f0-9]{40,64}$/.test(head)) commit = head;
  } catch { /* Una distribución sin .git no acredita un commit. */ }
  return Object.freeze({
    baseUrl: url.origin,
    timeoutMs: boundedInteger(env.OGID_TIMEOUT_MS, 30000, 100, 30000),
    maxResponseBytes: boundedInteger(env.OGID_MAX_RESPONSE_BYTES, 2097152, 1024, 4194304),
    maxOutputBytes: boundedInteger(env.OGID_MAX_OUTPUT_BYTES, 262144, 4096, 524288),
    commit, profile, operatorCredential, researchScope,
    maxConcurrent: boundedInteger(env.OGID_MAX_CONCURRENT, 4, 1, 8)
  });
}
