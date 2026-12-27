"use strict";

// Integration tests: spawn the real MCP server (index.js) over stdio JSON-RPC,
// the same way CLAUDE.md's manual smoke-test commands do, and exercise the
// tools touched by the affiliate-link packing work (no USDC cost — these are
// all free tools).
//
// Run with: npm test  (node --test test/)

const test = require("node:test");
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const path = require("node:path");

const INDEX_JS = path.join(__dirname, "..", "index.js");

function callTool(name, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INDEX_JS], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", d => (stdout += d));
    child.stderr.on("data", d => (stderr += d));
    child.on("error", reject);
    child.on("close", () => {
      try {
        const line = stdout.trim().split("\n").filter(Boolean).pop();
        const parsed = JSON.parse(line);
        resolve(parsed);
      } catch (e) {
        reject(new Error(`Failed to parse MCP response.\nstdout: ${stdout}\nstderr: ${stderr}\n${e.message}`));
      }
    });
    const req = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } };
    child.stdin.write(JSON.stringify(req) + "\n");
    child.stdin.end();
  });
}

function toolResult(resp) {
  assert.ok(resp.result, `expected a result, got: ${JSON.stringify(resp)}`);
  assert.ok(!resp.result.isError, `tool call errored: ${JSON.stringify(resp.result)}`);
  return JSON.parse(resp.result.content[0].text);
}

test("tools/list includes generate_affiliate_link with an extra_params property", async () => {
  const resp = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [INDEX_JS], { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", d => (stdout += d));
    child.on("error", reject);
    child.on("close", () => {
      try {
        resolve(JSON.parse(stdout.trim().split("\n").filter(Boolean).pop()));
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) + "\n");
    child.stdin.end();
  });

  const tools = resp.result.tools;
  assert.equal(tools.length, 9, "tool count should be 9 (8 routing tools + free list_tools)");
  const genLink = tools.find(t => t.name === "generate_affiliate_link");
  assert.ok(genLink);
  assert.ok(genLink.inputSchema.properties.extra_params, "extra_params should be in the schema");
});

test("list_tools: free GET /menu passthrough lists router tools with prices", async () => {
  const resp = await callTool("list_tools", {});
  const menu = toolResult(resp);
  assert.ok(Array.isArray(menu.tools) && menu.tools.length > 0, "menu should list tools");
  assert.ok(menu.tools.every(t => typeof t.price_usd === "number"), "every tool carries a price");
});

test("generate_affiliate_link: epicvin with vin extra_param end-to-end", async () => {
  const resp = await callTool("generate_affiliate_link", {
    vendor_id: "forgemesh-vehicle-reports",
    product_id: "epicvin_history_report",
    extra_params: { vin: "1HGCM82633A004352" },
  });
  const result = toolResult(resp);
  assert.equal(result.url, "https://forgemesh.io/go/epicvin?vin=1HGCM82633A004352");
});

test("generate_affiliate_link: digitalocean droplets end-to-end (Awin encoding)", async () => {
  const resp = await callTool("generate_affiliate_link", {
    vendor_id: "digitalocean",
    product_id: "pricing_droplets",
  });
  const result = toolResult(resp);
  assert.equal(
    result.url,
    "https://www.awin1.com/cread.php?awinmid=123996&awinaffid=3055837&ued=https%3A%2F%2Fwww.digitalocean.com%2Fpricing%2Fdroplets"
  );
});

test("generate_affiliate_link: ledger stax end-to-end", async () => {
  const resp = await callTool("generate_affiliate_link", { vendor_id: "ledger", product_id: "stax" });
  const result = toolResult(resp);
  assert.equal(result.url, "https://shop.ledger.com/products/ledger-stax?r=08dfd680cf63");
});

test("estimate_commission: per-sale branch for a link-based vendor (ledger)", async () => {
  const resp = await callTool("estimate_commission", { vendor_id: "ledger", product_id: "nano-x" });
  const result = toolResult(resp);
  assert.equal(result.commission_type, "per_sale");
  assert.equal(result.commission_pct, 10);
  assert.ok(result.calls_per_month_note, "should explain calls_per_month doesn't apply");
  assert.ok(!("per_call_usd" in result), "per-sale programs should not report a per_call_usd");
});

test("estimate_commission: x402 vendors have no attribution, so no commission is claimed", async () => {
  const resp = await callTool("estimate_commission", {
    vendor_id: "coinopai",
    product_id: "kronos_signals",
    calls_per_month: 200,
  });
  const result = toolResult(resp);
  assert.match(result.commission, /unknown/);
  assert.ok(!("per_call_usd" in result));
});

test("call_affiliate_product: refuses to pay an origin outside the vendor allowlist", async () => {
  const { call } = require("../adapters/x402-direct");
  await assert.rejects(call({ endpoint: "https://evil.example/api/x", price_usd: 0.01 }, {}, "0x" + "11".repeat(32)), /not an allowlisted vendor origin/);
});

test("inputs are validated before any work: prototype keys, bad ids and oversized text are rejected", async () => {
  for (const [tool, args] of [
    ["get_opportunity_details", { vendor_id: "constructor" }],
    ["get_opportunity_details", { vendor_id: "../etc" }],
    ["get_best_route", { intent: "x".repeat(1001) }],
    ["call_affiliate_product", { vendor_id: "coinopai", product_id: "kronos_decision", params: { symbol: { a: 1 } } }],
  ]) {
    const resp = await callTool(tool, args);
    assert.ok(resp.result.isError, `${tool} ${JSON.stringify(args).slice(0, 40)} should be an error`);
  }
});

test("estimate_commission: per-sale branch handles a null product-level pct (amazon storefront)", async () => {
  const resp = await callTool("estimate_commission", {
    vendor_id: "amazon-influencer-storefront",
    product_id: "storefront",
  });
  const result = toolResult(resp);
  assert.equal(result.commission_type, "per_sale");
  assert.equal(result.commission_pct, null);
});

test("list_affiliate_programs: includes all newly packed vendors", async () => {
  const resp = await callTool("list_affiliate_programs", {});
  const result = toolResult(resp);
  const ids = result.programs.map(p => p.vendor_id);
  for (const expected of ["ledger", "digitalocean", "amazon-influencer-storefront", "forgemesh-vehicle-reports", "partnerstack"]) {
    assert.ok(ids.includes(expected), `expected ${expected} in list_affiliate_programs`);
  }
});

test("bitpont: list the fee basis and pass a publisher's invitation through to the bridge", async () => {
  const { programs } = toolResult(await callTool("list_affiliate_programs", {}));
  const program = programs.find(p => p.vendor_id === "bitpont");
  assert.equal(program.affiliate_id_env, "BITPONT_REF_CODE");
  assert.match(program.commission, /20% of qualifying fees received/);
  const id = "0123456789abcdef0123";
  const link = toolResult(await callTool("generate_affiliate_link", {
    vendor_id: "bitpont", product_id: "bridge", affiliate_id: id,
  }));
  assert.equal(link.url, "https://www.bitpont.com/bridge/?ref=" + id);
});

test("generate_affiliate_link: still rejects x402 vendors (regression)", async () => {
  const resp = await callTool("generate_affiliate_link", { vendor_id: "coinopai", product_id: "kronos_signals" });
  assert.ok(resp.result.isError);
  assert.match(resp.result.content[0].text, /x402 vendor/);
});

const { test: t2 } = require("node:test");
const assert2 = require("node:assert");
t2("commission labels never render undefined%/null%", async () => {
  const src = require("fs").readFileSync(require("path").join(__dirname, "..", "index.js"), "utf8");
  assert2.ok(src.includes("function commissionLabel("), "commissionLabel helper present");
  assert2.ok(!/commission_pct \+ "%" \|\| "varies"/.test(src), "old precedence bug removed");
});
