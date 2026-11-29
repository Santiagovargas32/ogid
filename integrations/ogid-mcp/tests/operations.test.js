import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { OGID_OPERATIONS, operationPath } from "../../../backend/contracts/ogidOperations.js";
import { projectOperation } from "../../../backend/utils/researchProjection.js";
import { loadConfig } from "../src/config.js";
import { createReadClient } from "../src/client.js";
import { toolDefinitions, executeTool } from "../src/tools.js";
import { zodSchema } from "../src/operations.js";
const token = "fixture_" + "k".repeat(48);
test('agent-evidence denies live Awareness facts and health consults operational metadata only',async()=>{
 const config=loadConfig({OGID_RESEARCH_SCOPE:'agent-evidence'}),paths=[];
 const read=createReadClient(config,async url=>{paths.push(url.pathname);return Response.json({ok:true,data:{status:'ok'}});});
 await assert.rejects(read.operation('awareness',{}),{code:'FORBIDDEN_REQUEST'});
 const tools=toolDefinitions(config,read),query=tools.find(t=>t.name==='ogid_query');
 assert.throws(()=>query.schema.parse({operationId:'awareness',parameters:{}}));
 const result=await tools.find(t=>t.name==='ogid_health').run({});
 assert.deepEqual(paths,['/api/health']);assert.equal(result.data.awarenessMode,null);
});
test("el MCP del analista limita schema y ejecución a evidencia congelada sin cambiar research general", async () => {
  const config = loadConfig({ OGID_RESEARCH_SCOPE: "agent-evidence" });
  let requests = 0;
  const read = createReadClient(config, async () => {
    requests++;
    return new Response(JSON.stringify({ ok: true, data: { contractVersion: "1.5.0" } }), { headers: { "content-type": "application/json" } });
  });
  const tools = toolDefinitions(config, read);
  assert.deepEqual(tools.map(t => t.name).sort(), ["ogid_agent_clusters", "ogid_agent_evidence", "ogid_agent_evidence_chunk", "ogid_agent_proposal", "ogid_get_capabilities", "ogid_health", "ogid_query"]);
  const query = tools.find(t => t.name === "ogid_query");
  assert.throws(() => query.schema.parse({ operationId: "market.quotes", parameters: {} }));
  await assert.rejects(() => read.operation("market.quotes", {}), { code: "FORBIDDEN_REQUEST" });
  await assert.rejects(() => query.run({ operationId: "market.watchlist", parameters: {} }), { code: "FORBIDDEN_REQUEST" });
  assert.equal(requests, 0);
  const caps = await tools.find(t => t.name === "ogid_get_capabilities").run({});
  assert.ok(caps.data.operations.some(op => op.operationId === "agent.evidence"));
  assert.ok(!caps.data.operations.some(op => op.operationId === "market.quotes"));
  query.schema.parse({ operationId: "agent.evidence", parameters: { snapshotId: "snapshot" } });
  assert.equal('pathParameters' in query.schema.shape,false);
  assert.throws(()=>query.schema.parse({operationId:'agent.evidence',parameters:{snapshotId:'snapshot',domain:'news'},pathParameters:{id:'misplaced'}}));
  const general=toolDefinitions(loadConfig({}),read).find(t=>t.name==='ogid_query');
  assert.ok('pathParameters' in general.schema.shape);
  assert.equal(toolDefinitions(loadConfig({}), read).length, 10);
  assert.throws(() => loadConfig({ OGID_RESEARCH_SCOPE: "unknown" }));
  assert.throws(() => loadConfig({ OGID_RESEARCH_SCOPE: "agent-evidence", OGID_PROFILE: "operator" }));
});
test("las velas de investigación no pueden activar Yahoo; el operador conserva su ruta autorizada", async () => {
  let requests = 0;
  const config = loadConfig({});
  const read = createReadClient(config, async url => {
    requests++;
    assert.equal(url.searchParams.get("source"), "stored");
    assert.equal(url.searchParams.has("force"), false);
    return new Response(JSON.stringify({ ok: true, data: { candles: [] } }), { headers: { "content-type": "application/json" } });
  });
  await assert.rejects(read.operation("market.candles", { instrumentId: "fixture-id", source: "yahoo" }), { code: "INVALID_ARGUMENTS" });
  assert.equal(requests, 0);
  await read.operation("market.candles", { instrumentId: "fixture-id" });
  await read.operation("market.candles", { instrumentId: "fixture-id", source: "stored" });
  assert.equal(requests, 2);
  const operator = OGID_OPERATIONS.find(operation => operation.id === "market.candles.fetch");
  assert.equal(zodSchema(operator.parameters).parse({ instrumentId: "fixture-id", source: "yahoo" }).source, "yahoo");
  assert.equal(operator.profile, "operator");
  assert.equal(config.timeoutMs, 30000);
});
test("el contexto semanal compacto cabe en MCP y declara el muestreo sin modificar la historia completa", async () => {
  const config = loadConfig({});
  const history = Array.from({ length: 77 }, (_, index) => ({
    bucket: new Date(Date.UTC(2026, 9, 6) + index * 3600000).toISOString().slice(0, 13),
    observedAt: new Date(Date.UTC(2026, 9, 6) + index * 3600000).toISOString(),
    impacts: Array.from({ length: 18 }, (_, instrument) => ({ ticker: `symbol-${instrument}`, linkedArticles: Array.from({ length: 12 }, (_, article) => ({ id: `article-${article}`, title: "title ".repeat(10) })) }))
  }));
  const raw = { mode: "weekly", history, news: { articles: [], hasMore: false }, warnings: [] };
  const tools = toolDefinitions(config, async () => raw);
  const result = await executeTool(tools.find(tool => tool.name === "ogid_get_portfolio_context"), { mode: "weekly", limit: 3 }, config);
  assert.equal(result.isError, undefined);
  assert.equal(result.structuredContent.data.historyCoverage.storedObservations, 77);
  assert.equal(result.structuredContent.data.historyCoverage.returnedObservations, 4);
  assert.equal(result.structuredContent.data.historyCoverage.sampled, true);
  assert.equal(result.structuredContent.data.history[0].observedAt, history[23].observedAt);
  assert.equal(result.structuredContent.data.history.at(-1).observedAt, history.at(-1).observedAt);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= config.maxOutputBytes);
  assert.equal(raw.history.length, 77);
  raw.history = Array.from({ length: 30 }, (_, index) => ({ observedAt: new Date(Date.UTC(2026, 8, 1 + index)).toISOString(), impacts: [] }));
  const extended = await executeTool(tools.find(tool => tool.name === "ogid_get_portfolio_context"), { mode: "weekly" }, config);
  assert.equal(extended.structuredContent.data.history.length, 8);
  assert.equal(extended.structuredContent.data.history[0].observedAt, raw.history[0].observedAt);
  assert.equal(extended.structuredContent.data.history.at(-1).observedAt, raw.history.at(-1).observedAt);
});
function requiredSample(definition) {
  const sample=def=>Array.isArray(def.type)?sample({...def,type:def.type[0]}):def.type==='null'?null:def.type==='object'?requiredSample(def):def.type==='array'?Array.from({length:def.minItems??0},()=>sample(def.items)):def.type==='boolean'?true:def.format==='date-time'?'2026-10-06T12:00:00Z':def.type==='integer'?def.minimum||1:def.enum?.[0]??(def.pattern?.includes('{64}')?'a'.repeat(64):'fixture-id');
  return Object.fromEntries((definition.required || []).map(key => {
    const def = definition.properties[key];
    const value = key==='q'?'NVDA':key==='currency'?'USD':key==='requestId'?'fixture-request-0001':sample(def);
    return [key, value];
  }));
}
test("cada operación operador usa método/ruta/esquema fijo, credencial de alcance y proyección revisada", async () => {
  const requests = [];
  const server = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    requests.push({ method: req.method, url: req.url, id: req.headers["x-ogid-mcp-operation"], auth: req.headers.authorization, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : undefined });
    res.setHeader("content-type", "application/json"); res.end(JSON.stringify({ ok: true, data: { generatedAt: "2026-10-06T12:00:00Z", summary: { count: 3, token: "DO_NOT_LEAK" }, items: [{ fullText: "DO_NOT_LEAK" }], token: "DO_NOT_LEAK", historyDir: "/home/private" } }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const operations = OGID_OPERATIONS.filter(operation => operation.profile === "operator");
  const config = { ...loadConfig({}), baseUrl: `http://127.0.0.1:${server.address().port}`, profile: "operator", operatorCredential: { token, scopes: [...new Set(operations.map(operation => operation.scope))] } };
  const read = createReadClient(config);
  try {
    for (const operation of operations) {
      const params = requiredSample(operation.parameters); const body = operation.body ? requiredSample(operation.body) : undefined; const path = operation.pathParameters ? { id: "fixture-id" } : undefined;
      const data = await read.operation(operation.id, params, body, path); const request = requests.at(-1);
      assert.equal(request.id, operation.id); assert.equal(request.auth, "Bearer " + token); assert.equal(request.method, operation.method);
      assert.equal(new URL(request.url, config.baseUrl).pathname, operationPath(operation, path)); assert.deepEqual(request.body, body);
      for (const [key, value] of Object.entries(operation.fixed)) assert.equal(new URL(request.url, config.baseUrl).searchParams.get(key), String(value));
      assert.ok(!JSON.stringify(projectOperation(operation, data)).includes("DO_NOT_LEAK"));
      assert.throws(() => zodSchema(operation.parameters).parse({ ...params, url: "http://evil" }));
      assert.throws(() => zodSchema(operation.parameters).parse({ ...params, force: true }));
    }
    const limited = { ...config, operatorCredential: { token, scopes: ["admin:read"] } };
    const tool = toolDefinitions(limited, createReadClient(limited)).find(item => item.name === "ogid_operator"); assert.ok(tool);
    assert.equal((await executeTool(tool, { operationId: "market.watchlist.update", body: { instrumentIds: [] } }, limited)).isError, true);
    const research = toolDefinitions(loadConfig({}), async () => ({})); assert.ok(!research.some(item => item.name === "ogid_operator"));
    const query = research.find(item => item.name === "ogid_query");
    for (const operation of operations) assert.throws(() => query.schema.parse({ operationId: operation.id, parameters: {} }));
  } finally { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
});
test("credenciales operador privadas, perfil inválido y secretos nunca publicados en discovery", async () => {
  const root = mkdtempSync(join(tmpdir(), "ogid-credential-test-")); const file = join(root, "credential.json");
  writeFileSync(file, JSON.stringify({ token, scopes: ["admin:read"] }), { mode: 0o600 });
  const config = loadConfig({ OGID_PROFILE: "operator", OGID_OPERATOR_CREDENTIAL_FILE: file }); assert.equal(config.profile, "operator");
  assert.throws(() => loadConfig({ OGID_PROFILE: "operator" })); assert.throws(() => loadConfig({ OGID_PROFILE: "invalid" }));
  const tools = toolDefinitions(config, async () => ({ contractVersion: "1.0.0", newsCoverage: {} }));
  const output = await executeTool(tools.find(tool => tool.name === "ogid_get_capabilities"), {}, config); assert.equal(output.isError, undefined); assert.ok(!JSON.stringify(output).includes(token));
  chmodSync(file, 0o644); assert.throws(() => loadConfig({ OGID_PROFILE: "operator", OGID_OPERATOR_CREDENTIAL_FILE: file }));
});
test("el cliente acota concurrencia y no reintenta mutaciones ante 503", async () => {
  let active = 0; let peak = 0; let writes = 0;
  const mock = async (_url, options) => {
    if (options.method !== "GET") { writes++; return new Response("DO_NOT_LEAK", { status: 503 }); }
    active++; peak = Math.max(peak, active); await new Promise(resolve => setTimeout(resolve, 10)); active--;
    return new Response(JSON.stringify({ ok: true, data: { status: "ok" } }), { headers: { "content-type": "application/json" } });
  };
  const config = { ...loadConfig({}), maxConcurrent: 2, profile: "operator", operatorCredential: { token, scopes: ["intel:refresh"] } }; const read = createReadClient(config, mock);
  await Promise.all(Array.from({ length: 8 }, () => read("/api/health"))); assert.equal(peak, 2);
  await assert.rejects(read.operation("intel.refresh", {}, {})); assert.equal(writes, 1);
});
