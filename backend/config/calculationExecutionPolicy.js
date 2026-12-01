import {readFileSync} from "node:fs";
import {resolve} from "node:path";
import {CONDITIONS_CAPABILITY} from "../storage/marketConditionsCapability.js";

const modes = new Set(["continuous", "on-demand"]);

export function loadCalculationExecutionPolicy(filename, baseDir) {
  const continuous = Object.freeze({version:1, capabilities:Object.freeze({[CONDITIONS_CAPABILITY]:"continuous"})});
  if (!filename) return continuous;
  try {
    const value = JSON.parse(readFileSync(resolve(baseDir, filename), "utf8"));
    const capabilityModes = value.capabilities;
    if (value.version !== 1 || Object.keys(value).length !== 2 ||
        !capabilityModes || Array.isArray(capabilityModes) || typeof capabilityModes !== "object" ||
        Object.keys(capabilityModes).some(name => name !== CONDITIONS_CAPABILITY || !modes.has(capabilityModes[name]))) {
      throw new Error("Unsupported calculation execution policy");
    }
    return Object.freeze({version:1, capabilities:Object.freeze({...continuous.capabilities,...capabilityModes})});
  } catch (cause) {
    throw Object.assign(new Error("Política de ejecución analítica inválida.",{cause}),
      {code:"CALCULATION_EXECUTION_POLICY_INVALID"});
  }
}
