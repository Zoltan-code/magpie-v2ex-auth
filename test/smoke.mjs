// 本地自测：不联网，把 globalThis.fetch 换成假的 V2EX，逐条检查钩子的行为。
// 运行：node test/smoke.mjs
import assert from "node:assert/strict";
import { V2EXAuthPlugin } from "../index.mjs";

const calls = [];
let handler = async () => new Response("{}", { status: 200 });

globalThis.fetch = async (input, init = {}) => {
  const url = typeof input === "string" ? input : input.url;
  const headers = new Headers(init.headers);
  calls.push({ url, method: init.method ?? "GET", authorization: headers.get("authorization") });
  return handler(url, init, headers);
};

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function make(options) {
  return V2EXAuthPlugin({ client: {}, directory: "/tmp" }, options);
}

/* 1. config 钩子：声明供应商和登录前的占位模型 */
{
  const hooks = await make();
  const cfg = {};
  await hooks.config(cfg);
  const provider = cfg.provider.v2ex;
  assert.equal(provider.name, "V2EX AI");
  assert.equal(provider.npm, "@ai-sdk/openai-compatible");
  assert.equal(provider.api, "https://edge.v2ex.com/chat/v1");
  assert.deepEqual(Object.keys(provider.models), ["coder"]);
  assert.equal(provider.models.coder.limit.context, 131072);
}

/* 2. options 覆盖默认上下文 / 输出长度 */
{
  const hooks = await make({ context: 1000000, output: 64000 });
  const cfg = {};
  await hooks.config(cfg);
  assert.deepEqual(cfg.provider.v2ex.models.coder.limit, { context: 1000000, output: 64000 });
}

/* 3. loader：把 Token 变成 Bearer 头，且不动请求里原本的头 */
{
  const hooks = await make();
  const loader = await hooks.auth.loader(async () => ({ type: "api", key: "  Bearer abc-123  " }));
  assert.equal(loader.baseURL, "https://edge.v2ex.com/chat/v1");

  let seen;
  handler = async (_url, init) => {
    seen = new Headers(init.headers);
    return json({ ok: true });
  };
  await loader.fetch("https://edge.v2ex.com/chat/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(seen.get("authorization"), "Bearer abc-123");
  assert.equal(seen.get("content-type"), "application/json");
}

/* 4. loader：没登录就什么都不改 */
{
  const hooks = await make();
  const loader = await hooks.auth.loader(async () => null);
  assert.deepEqual(loader, {});
}

/* 5. models 钩子：动态拉取角色设定，重名去重，id 保留原名 */
{
  const hooks = await make();
  handler = async (url) => {
    if (url.endsWith("/models")) {
      return json({
        data: [
          { id: "coder" },
          { id: "我的助手" },
          { id: "Helper", context_length: 524288 },
          { id: "Helper" }, // 重名，应拿到不同的键
          { id: "a/b c" },
          { id: "" }, // 空名，跳过
          "coder-m3", // 纯字符串条目也认
        ],
      });
    }
    return json({});
  };

  const provider = { models: { coder: { name: "coder" } } };
  const models = await hooks.provider.models(provider, { auth: { type: "api", key: "abc" } });
  const keys = Object.keys(models);
  assert.ok(keys.includes("coder"));
  assert.ok(keys.includes("我的助手"));
  assert.ok(keys.includes("helper"));
  assert.ok(keys.includes("helper-2"));
  assert.ok(keys.includes("a-b-c"));
  assert.ok(keys.includes("coder-m3"));
  assert.equal(models.helper.id, "Helper");
  assert.equal(models.helper.limit.context, 524288);
  assert.equal(models["a-b-c"].id, "a/b c");
  assert.equal(models.coder.reasoning, true);
  assert.equal(models.coder.tool_call, true);
  assert.equal(models.coder.free, true);
  assert.equal(calls.at(-1).authorization, "Bearer abc");
}

/* 6. models 钩子：exclude / only / vision */
{
  const hooks = await make({ exclude: ["other"], only: ["helper", "coder"], vision: true });
  handler = async () => json([{ id: "Helper" }, { id: "coder" }, { id: "other" }]);
  const models = await hooks.provider.models({ models: { coder: {} } }, { auth: { key: "abc" } });
  assert.deepEqual(Object.keys(models).sort(), ["coder", "helper"]);
  assert.deepEqual(models.coder.modalities.input, ["text", "image"]);
}

/* 7. models 钩子：拉取失败就退回 provider.models */
{
  const hooks = await make();
  handler = async () => new Response("boom", { status: 500 });
  const provider = { models: { coder: { name: "coder" } } };
  assert.equal(await hooks.provider.models(provider, { auth: { key: "abc" } }), provider.models);
  handler = async () => {
    throw new Error("ECONNRESET");
  };
  assert.equal(await hooks.provider.models(provider, { auth: { key: "abc" } }), provider.models);
}

/* 8. usage 钩子：配额百分比 + 重置时间（秒 → 毫秒） */
{
  const hooks = await make();
  handler = async () =>
    json({
      active: true,
      total: 1000000,
      used: 370000,
      remaining: 630000,
      percent: 37,
      start: 1700000000,
      end: 1700018000,
      extra_usage: { remaining: 1200000 },
    });
  const usage = await hooks.auth.usage(async () => ({ key: "abc" }));
  assert.equal(usage.windows.length, 1);
  assert.equal(usage.windows[0].name, "5 小时窗口");
  assert.equal(usage.windows[0].used, 37);
  assert.equal(usage.windows[0].resetsAt, 1700018000000);
  assert.equal(usage.windows[0].span, 5 * 3600);
  assert.match(usage.plan, /AI Chat/);
  assert.match(usage.plan, /额外 1\.2M/);
  assert.equal(calls.at(-1).url, "https://edge.v2ex.com/api/v2/chat/quota");
}

/* 9. usage 钩子：只给了 total/used 时自己算百分比 */
{
  const hooks = await make();
  handler = async () => json({ total: 1000000, used: 250000, resets_in: 3600 });
  const usage = await hooks.auth.usage(async () => ({ key: "abc" }));
  assert.equal(usage.windows[0].used, 25);
  assert.ok(usage.windows[0].resetsAt > Date.now());
}

/* 10. usage 钩子：窗口还没开始时不出进度条 */
{
  const hooks = await make();
  handler = async () => json({ active: false, total: 0, used: 0, percent: 0 });
  const usage = await hooks.auth.usage(async () => ({ key: "abc" }));
  assert.equal(usage.windows.length, 0);
  assert.match(usage.plan, /窗口未开始/);
}

/* 11. usage 钩子：接口报错时给出 error，而不是抛出 */
{
  const hooks = await make();
  handler = async () => json({ error: { code: "invalid_api_key" } }, 401);
  const usage = await hooks.auth.usage(async () => ({ key: "abc" }));
  assert.match(usage.error, /401/);
  assert.equal(usage.windows.length, 0);
}

/* 12. usage 钩子：V2EX 真实响应（包在 result 里，字段是 used_percent / period_end） */
{
  const hooks = await make();
  handler = async () =>
    json({
      success: true,
      message: "Current AI Chat 5h quota",
      result: {
        active: true,
        total_tokens: 8020000,
        used_tokens: 166280,
        remaining_tokens: 7853720,
        used_percent: 2,
        period_start: 1796391765,
        period_end: 1796409765,
        extra_usage: {
          pack_count: 1,
          total_tokens: 12000000,
          used_tokens: 34897,
          remaining_tokens: 11965103,
        },
      },
    });
  const usage = await hooks.auth.usage(async () => ({ key: "abc" }));
  assert.equal(usage.windows.length, 1);
  assert.equal(usage.windows[0].used, 2);
  assert.equal(usage.windows[0].resetsAt, 1796409765000);
  assert.match(usage.plan, /剩余 7\.9M/);
  assert.match(usage.plan, /额外 12M/);
}

/* 13. proxy 选项：选项优先，其次环境变量 */
{
  const { _internal } = await import("../index.mjs");
  assert.equal(_internal.readSettings({ proxy: " http://127.0.0.1:7897 " }).proxy, "http://127.0.0.1:7897");
  process.env.HTTPS_PROXY = "http://127.0.0.1:1080";
  assert.equal(_internal.readSettings({}).proxy, "http://127.0.0.1:1080");
  delete process.env.HTTPS_PROXY;
}

/* 14. usage 钩子：success:false 时把 message 交出来 */
{
  const hooks = await make();
  handler = async () => json({ success: false, message: "Token not found" }, 200);
  const usage = await hooks.auth.usage(async () => ({ key: "abc" }));
  assert.equal(usage.error, "Token not found");
}

console.log("✓ 全部自测通过（14 组）");
