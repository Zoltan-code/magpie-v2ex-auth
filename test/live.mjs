// 真实联调：从 magpie 的 plugin-auth.json 取已登录的 Token，问一次配额和模型列表。
// 用法：bun test/live.mjs [代理地址]    例：bun test/live.mjs http://127.0.0.1:7897
// 只读 Token，不打印。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { V2EXAuthPlugin } from "../index.mjs";

const authFile = path.join(os.homedir(), ".config", "magpie", "plugin-auth.json");
const token = JSON.parse(fs.readFileSync(authFile, "utf8")).v2ex?.key;
if (!token) {
  console.error("还没登录 v2ex：先跑 magpie plugin login v2ex");
  process.exit(1);
}

const proxy = process.argv[2] ?? process.env.HTTPS_PROXY ?? "";
if (proxy) console.log(`走代理 ${proxy}`);
else console.log("直连（国内网络大概率不通）");

const hooks = await V2EXAuthPlugin({}, proxy ? { proxy } : {});

const usage = await hooks.auth.usage(async () => ({ type: "api", key: token }));
console.log("配额卡片：", JSON.stringify(usage, null, 2));

const models = await hooks.provider.models({ models: {} }, { auth: { type: "api", key: token } });
const names = Object.values(models).map((m) => m.id);
console.log(`模型（${names.length}）：`, names.join("、"));
