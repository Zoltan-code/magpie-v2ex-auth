/**
 * magpie / OpenCode 供应商插件：V2EX AI Chat
 *
 * 登录方式：V2EX Personal Access Token（Authorization: Bearer …）
 * 对话接口：https://edge.v2ex.com/chat/v1（OpenAI 兼容，model 填「角色设定」名称）
 * 配额接口：https://edge.v2ex.com/api/v2/chat/quota
 *
 * 一个角色设定（persona）= magpie 里的一个模型。列表在账号登录后动态拉取，
 * 这样用户自建的角色设定和社区公开的角色设定都会出现，无需改代码。
 */

import { ICON } from "./icon.mjs";

const PROVIDER = "v2ex";
const CHAT_BASE = "https://edge.v2ex.com/chat/v1";
const API_BASE = "https://edge.v2ex.com/api/v2";
const VERSION = "0.1.0";

/** 角色设定的上下文长度接口不返回，给一个保守默认值；真实值可用插件 options 覆盖。 */
const DEFAULTS = { context: 131072, output: 32768 };

/** 还没登录时的占位模型：V2EX 文档里点名的公共角色设定。 */
const FALLBACK_MODELS = {
  coder: {
    name: "coder",
    limit: { ...DEFAULTS },
    reasoning: true,
    tool_call: true,
    modalities: { input: ["text"] },
    cost: { input: 0, output: 0 },
    free: true,
  },
};

/* ------------------------------------------------------------------ 工具函数 */

function readSettings(options) {
  const o = options && typeof options === "object" ? options : {};
  const ctx = Number(o.context);
  const out = Number(o.output);
  return {
    context: Number.isFinite(ctx) && ctx > 0 ? Math.round(ctx) : DEFAULTS.context,
    output: Number.isFinite(out) && out > 0 ? Math.round(out) : DEFAULTS.output,
    vision: o.vision === true,
    only: Array.isArray(o.only) ? o.only.map((s) => String(s).trim().toLowerCase()) : [],
    exclude: Array.isArray(o.exclude) ? o.exclude.map((s) => String(s).trim().toLowerCase()) : [],
    // 插件宿主是独立的 Bun 进程，默认直连；V2EX 在大陆通常要过代理。
    // 选项优先，其次沿用 shell 里的 HTTP(S)_PROXY / ALL_PROXY。
    proxy: String(
      (typeof o.proxy === "string" && o.proxy.trim()) ||
        process.env.HTTPS_PROXY ||
        process.env.https_proxy ||
        process.env.ALL_PROXY ||
        process.env.all_proxy ||
        process.env.HTTP_PROXY ||
        process.env.http_proxy ||
        "",
    ).trim(),
  };
}

/** 登录信息里的 Token：容忍用户粘贴了 "Bearer xxx"，也容忍多余空白。 */
function tokenOf(auth) {
  const raw = auth?.key ?? (typeof auth?.access === "string" ? auth.access : undefined);
  if (typeof raw !== "string") return "";
  return raw.trim().replace(/^Bearer\s+/i, "").trim();
}

function authHeaders(token) {
  return { authorization: `Bearer ${token}`, accept: "application/json" };
}

/** 带代理的请求参数（Bun 的 fetch 认 proxy 选项；Node 会忽略，不影响） */
function fetchOptions(token, proxy) {
  const opts = { headers: authHeaders(token) };
  if (proxy) opts.proxy = proxy;
  return opts;
}

/** V2EX 的响应统一包在 { success, message, result } 里，这里把 result 拆出来 */
function unwrap(body) {
  if (!body || typeof body !== "object") return {};
  if (body.result && typeof body.result === "object") return body.result;
  if (body.data && typeof body.data === "object" && !Array.isArray(body.data)) return body.data;
  return body;
}

function personaName(item) {
  if (typeof item === "string") return item.trim();
  if (!item || typeof item !== "object") return "";
  const raw = item.id ?? item.name ?? item.persona ?? item.slug ?? item.model;
  return typeof raw === "string" ? raw.trim() : "";
}

/** /models 的响应可能是 {data:[…]}、{models:[…]} 或直接一个数组，都认。 */
function personaList(body) {
  const arr = Array.isArray(body)
    ? body
    : Array.isArray(body?.data)
      ? body.data
      : Array.isArray(body?.models)
        ? body.models
        : Array.isArray(body?.personas)
          ? body.personas
          : [];
  return arr.map((it) => (typeof it === "string" ? it : it ?? {}));
}

/**
 * 模型键名要能被 agent 写成 provider/model，所以把角色设定名压成安全 slug；
 * 真正的 API id 仍然原样放在 id 字段，发给 V2EX 的 model 就是角色设定名。
 */
function slugify(name, taken) {
  let s = name
    .toLowerCase()
    .replace(/[^\p{L}\p{N}._-]+/gu, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-._]+|[-._]+$/g, "");
  if (!s) s = "persona";
  let key = s;
  let n = 2;
  while (taken.has(key)) key = `${s}-${n++}`;
  taken.add(key);
  return key;
}

function positiveNumbers(obj, keys) {
  if (!obj || typeof obj !== "object") return undefined;
  for (const key of keys) {
    const v = obj[key];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  }
  return undefined;
}

/** 时间戳可能是秒或毫秒，统一成毫秒。 */
function timestamp(obj, keys) {
  const raw = positiveNumbers(obj, keys);
  if (raw == null) return undefined;
  return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000);
}

function formatTokens(n) {
  if (!Number.isFinite(n)) return "";
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(Math.round(n));
}

function modelFromPersona(name, item, settings) {
  const ctx =
    positiveNumbers(item, ["context_length", "context_window", "max_context_tokens", "max_input_tokens"]) ??
    positiveNumbers(item?.limit, ["context", "input"]) ??
    settings.context;
  const out =
    positiveNumbers(item, ["max_output_tokens", "output_length"]) ??
    positiveNumbers(item?.limit, ["output"]) ??
    settings.output;
  const vision =
    settings.vision ||
    item?.capabilities?.vision === true ||
    item?.vision === true ||
    (Array.isArray(item?.input_modalities) && item.input_modalities.includes("image"));

  return {
    name,
    id: name, // 发给 V2EX 的 model 就是角色设定名
    limit: { context: Math.round(ctx), output: Math.round(out) },
    reasoning: true, // 支持 reasoning_content / reasoning_effort
    tool_call: true,
    modalities: { input: vision ? ["text", "image"] : ["text"] },
    variants: { low: {}, medium: {}, high: {} }, // 映射到 reasoning_effort
    cost: { input: 0, output: 0 },
    free: true, // 走账号配额，不计美元费用
  };
}

/* ------------------------------------------------------------------ 插件本体 */

export const V2EXAuthPlugin = async (_input, options) => {
  const settings = readSettings(options);

  return {
    // 供应商与「还没登录时」的模型
    config: async (cfg) => {
      cfg.provider ??= {};
      cfg.provider[PROVIDER] ??= {
        name: "V2EX AI",
        npm: "@ai-sdk/openai-compatible", // 走 Chat Completions
        api: CHAT_BASE,
        models: Object.fromEntries(
          Object.entries(FALLBACK_MODELS).map(([key, model]) => [
            key,
            { ...model, limit: { context: settings.context, output: settings.output } },
          ]),
        ),
      };
    },

    auth: {
      provider: PROVIDER,
      icon: ICON, // V2EX 官方图标（192×192 PNG 的 data URI），见 icon.mjs
      methods: [
        {
          type: "api",
          label: "V2EX Personal Access Token",
          placeholder: "在 edge.v2ex.com/settings/tokens 创建，形如 xxxxxxxx-xxxx-…",
        },
      ],

      // 这个账号的每个请求带什么
      async loader(getAuth) {
        const token = tokenOf(await getAuth());
        if (!token) return {};
        return {
          baseURL: CHAT_BASE,
          async fetch(input, init) {
            const headers = new Headers(init?.headers);
            headers.set("authorization", `Bearer ${token}`);
            return fetch(input, { ...init, headers, ...(settings.proxy ? { proxy: settings.proxy } : {}) });
          },
        };
      },

      // 5 小时配额窗口（magpie 自己的钩子，OpenCode 忽略）
      async usage(getAuth) {
        const token = tokenOf(await getAuth());
        if (!token) return { windows: [] };

        let res;
        try {
          res = await fetch(`${API_BASE}/chat/quota`, fetchOptions(token, settings.proxy));
        } catch (err) {
          return { error: `连不上 V2EX：${err?.message ?? err}`, windows: [] };
        }
        if (!res.ok) return { error: `V2EX 返回 ${res.status}`, windows: [] };

        let body;
        try {
          body = await res.json();
        } catch {
          return { error: "V2EX 配额接口返回的不是 JSON", windows: [] };
        }
        if (body?.success === false) {
          return { error: body?.message ? String(body.message) : "V2EX 拒绝了配额查询", windows: [] };
        }

        // 真实结构是 { success, message, result: { active, total_tokens, used_tokens, … } }
        const q = unwrap(body);
        const active = q?.active === undefined ? true : Boolean(q.active);
        const total = positiveNumbers(q, ["total", "total_tokens", "quota", "quota_total", "total_quota"]);
        const usedTokens = positiveNumbers(q, ["used", "used_tokens", "usage", "used_quota"]);
        const remaining = positiveNumbers(q, ["remaining", "remaining_tokens"]);
        let percent = positiveNumbers(q, ["percent", "percentage", "used_percent", "percent_used", "usage_percent"]);
        if (percent == null && total && usedTokens != null) percent = (usedTokens / total) * 100;
        if (percent != null) percent = Math.max(0, Math.min(100, percent));

        let resetsAt = timestamp(q, [
          "end",
          "ends_at",
          "window_end",
          "period_end",
          "resets_at",
          "reset_at",
        ]);
        if (resetsAt == null) {
          const inSec = positiveNumbers(q, ["resets_in", "remaining_seconds", "seconds_left"]);
          if (inSec != null) resetsAt = Date.now() + inSec * 1000;
        }

        const extraRemaining =
          positiveNumbers(q?.extra_usage, ["remaining", "remaining_tokens", "left"]) ??
          (typeof q?.extra_usage === "number" ? q.extra_usage : undefined);

        const windows = [];
        if (active && percent != null) {
          windows.push({
            name: "5 小时窗口",
            used: Math.round(percent * 10) / 10,
            ...(resetsAt ? { resetsAt } : {}),
            span: 5 * 3600,
          });
        }

        const planBits = ["AI Chat"];
        if (!active) planBits.push("窗口未开始");
        if (remaining != null) planBits.push(`剩余 ${formatTokens(remaining)}`);
        if (extraRemaining != null) planBits.push(`额外 ${formatTokens(extraRemaining)}`);

        return { plan: planBits.join(" · "), windows };
      },
    },

    // 这个账号有哪些角色设定
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        const token = tokenOf(auth);
        if (!token) return provider.models;

        let list;
        try {
          const res = await fetch(`${CHAT_BASE}/models`, fetchOptions(token, settings.proxy));
          if (!res.ok) return provider.models; // 让 magpie 保留原来的列表
          list = personaList(await res.json());
        } catch {
          return provider.models;
        }

        const taken = new Set();
        const models = {};
        for (const item of list) {
          const name = personaName(item);
          if (!name) continue;
          const lower = name.toLowerCase();
          if (settings.exclude.includes(lower)) continue;
          if (settings.only.length && !settings.only.includes(lower)) continue;
          models[slugify(name, taken)] = modelFromPersona(name, item, settings);
        }

        return Object.keys(models).length ? models : provider.models;
      },
    },
  };
};

// 自测用，避免污染对外导出的插件函数
export const _internal = { tokenOf, personaList, personaName, slugify, modelFromPersona, readSettings, timestamp };
