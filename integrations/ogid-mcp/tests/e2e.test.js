import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";

test("MCP editorial real con SQLite, permisos y paginación por cursor",async()=>{
  createRequire(import.meta.url)("../../../backend/tests/testSetup.cjs");
  const { createAppServer } = await import("../../../backend/editorialServer.js");
  const directory=mkdtempSync(join(tmpdir(),'ogid-mcp-pages-'));
  const runtime=createAppServer({port:0,storage:{enabled:true,businessEnabled:true,databasePath:join(directory,'db.sqlite')},news:{providers:[],rssFeeds:[]}});
  await runtime.start();
  const archive = runtime.app.locals.newsArchive;
  await archive.ingest(Array.from({ length: 43 }, (_, index) => ({ id: `fixture-${index}`, title: `Sanctions report ${index}`, url: `https://example.org/item/${index}`, provider: "rss", publishedAt: new Date(Date.now() - 1000 * index).toISOString() })));
  const client = new Client({ name: "ogid-research-e2e", version: "1.0" }); const transport = new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../src/index.js", import.meta.url))], env: { PATH: process.env.PATH, OGID_BASE_URL: `http://127.0.0.1:${runtime.server.address().port}` }, stderr: "pipe" });
  try {
    await client.connect(transport); assert.equal(client.getServerVersion().version, "0.4.5"); assert.equal((await client.listTools()).tools.length, 8);
    const call = async (name, args = {}) => { const result = await client.callTool({ name, arguments: args }); assert.ok(!result.isError, `${name}: ${result.structuredContent?.error?.code}`); return result.structuredContent.data; };
    const capabilities = await call("ogid_get_capabilities"); assert.equal(capabilities.profile, "research"); assert.ok(capabilities.operations.every(operation => operation.permission === "read:stored"));
    for (const name of ["ogid_health", "ogid_get_news", "ogid_get_awareness", "ogid_get_awareness_sources"]) await call(name);
    const first = await call("ogid_search_news", { q:"Sanctions", limit: 5 }); assert.equal(first.total, 43); assert.equal(first.articles.length, 5);
    const ids = first.articles.map(article => article.id); let cursor = first.nextCursor;
    while (cursor) { const page = await call("ogid_search_news", { cursor, limit: 10 }); ids.push(...page.articles.map(article => article.id)); cursor = page.nextCursor; }
    assert.equal(new Set(ids).size, 43);
    const item = await call("ogid_get_news_item", { id: ids[0] }); assert.equal(item.article.id, ids[0]);
    for (const id of ['market.watchlist','market.quotes','agent.evidence','portfolio.context','signals.delta']) {
      const result=await client.callTool({name:'ogid_query',arguments:{operationId:id}});
      assert.equal(result.isError,true);
    }
  } finally {
    await client.close();
    await runtime.stop();
    rmSync(directory,{recursive:true,force:true});
  }
});
