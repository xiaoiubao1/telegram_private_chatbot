
import { DurableObject } from "cloudflare:workers";

// Per-user serialized verification gate and pending-message queue.
export class UserSessionDO extends DurableObject {
    async fetch(request) {
        if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
        let input;
        try { input = await request.json(); } catch { return Response.json({ ok: false, error: "invalid_json" }, { status: 400 }); }
        const action = input.action;
        const result = await this.ctx.storage.transaction(async (txn) => {
            const state = await txn.get("state") || {
                initialized: false, verified: false, trusted: false,
                lastActivity: 0, draining: false, queue: []
            };
            const now = Date.now();
            if (action === "gate") {
                if (!state.initialized) {
                    state.initialized = true;
                    state.trusted = input.verifiedStatus === "trusted";
                    state.verified = Boolean(input.verifiedStatus);
                    state.lastActivity = Number(input.lastActivity || 0);
                }
                if (state.verified && !state.trusted && state.lastActivity > 0 &&
                    now - state.lastActivity >= Number(input.inactivitySeconds || 86400) * 1000) {
                    state.verified = false;
                    state.lastActivity = 0;
                }
                if (state.verified && !state.draining) {
                    if (!state.trusted) state.lastActivity = now;
                    await txn.put("state", state);
                    return { allow: true, verified: true, trusted: state.trusted };
                }
                const messageId = Number(input.messageId || 0);
                if (messageId > 0 && !state.queue.includes(messageId)) {
                    state.queue.push(messageId);
                    state.queue = state.queue.slice(-10);
                }
                await txn.put("state", state);
                return { allow: false, challenge: !state.verified, draining: state.draining };
            }
            if (action === "complete") {
                state.initialized = true;
                state.verified = true;
                state.trusted = false;
                state.lastActivity = now;
                state.draining = true;
                await txn.put("state", state);
                return { ok: true };
            }
            if (action === "take") {
                const ids = state.queue.slice();
                state.queue = [];
                if (ids.length === 0) state.draining = false;
                await txn.put("state", state);
                return { ids, done: ids.length === 0 };
            }
            if (action === "reset") {
                state.initialized = true;
                state.verified = false;
                state.trusted = false;
                state.lastActivity = 0;
                state.draining = false;
                state.queue = [];
                await txn.put("state", state);
                return { ok: true };
            }
            if (action === "trust") {
                state.initialized = true;
                state.verified = true;
                state.trusted = true;
                state.lastActivity = now;
                state.draining = false;
                state.queue = [];
                await txn.put("state", state);
                return { ok: true, verified: true, trusted: true };
            }
            if (action === "status") {
                return { verified: Boolean(state.verified), trusted: Boolean(state.trusted), draining: Boolean(state.draining), initialized: Boolean(state.initialized) };
            }
            if (action === "getSettings") {
                const settings = await txn.get("admin_settings");
                return { settings: settings || null };
            }
            if (action === "saveSettings") {
                const settings = input.settings;
                if (!settings || typeof settings !== "object") return { ok: false, error: "invalid_settings" };
                await txn.put("admin_settings", settings);
                return { ok: true, settings };
            }
            return { ok: false, error: "unknown_action" };
        });
        return Response.json(result);
    }
}
// Cloudflare Worker：Telegram 双向机器人 v5.3

// --- 配置常量 ---
const CONFIG = {
    VERIFY_ID_LENGTH: 12,
    VERIFY_EXPIRE_SECONDS: 300,         // 5分钟
    VERIFIED_EXPIRE_SECONDS: 2592000,   // 30天
    INACTIVITY_REVERIFY_SECONDS: 86400, // 连续24小时无消息后重新验证
    MEDIA_GROUP_EXPIRE_SECONDS: 60,
    MEDIA_GROUP_DELAY_MS: 3000,         // 3秒（从2秒增加）
    PENDING_MAX_MESSAGES: 10,           // 验证期间最多暂存的消息数
    ADMIN_CACHE_TTL_SECONDS: 300,       // 管理员权限缓存 5 分钟
    NEEDS_REVERIFY_TTL_SECONDS: 600,    // 标记需重新验证的 TTL（用于并发兜底）
    RATE_LIMIT_MESSAGE: 45,
    RATE_LIMIT_VERIFY: 3,
    RATE_LIMIT_WINDOW: 60,
    BUTTON_COLUMNS: 2,
    MAX_TITLE_LENGTH: 128,
    MAX_NAME_LENGTH: 30,
    API_TIMEOUT_MS: 10000,
    CLEANUP_BATCH_SIZE: 10,
    MAX_CLEANUP_DISPLAY: 20,
    CLEANUP_LOCK_TTL_SECONDS: 1800,     // /cleanup 防并发锁 30 分钟
    MAX_RETRY_ATTEMPTS: 3,
    THREAD_HEALTH_TTL_MS: 60000
};

// 线程健康检查缓存，减少频繁探测请求
const threadHealthCache = new Map();
// 验证成功后的短时实例缓存：缓解 KV 边缘缓存/最终一致性造成的紧接着发消息被误判未验证。
const recentlyVerifiedCache = new Map();
const RECENT_VERIFIED_CACHE_MS = 5 * 60 * 1000;
function rememberVerified(userId, status = "1") {
    recentlyVerifiedCache.set(String(userId), { status, expiresAt: Date.now() + RECENT_VERIFIED_CACHE_MS });
}
function forgetVerified(userId) {
    recentlyVerifiedCache.delete(String(userId));
}
async function getVerifiedStatus(env, userId) {
    const id = String(userId);
    const cached = recentlyVerifiedCache.get(id);
    if (cached && cached.expiresAt > Date.now()) return cached.status;
    if (cached) recentlyVerifiedCache.delete(id);
    const status = await env.TOPIC_MAP.get(`verified:${id}`);
    if (status) rememberVerified(id, status);
    return status;
}
// 同一实例内的并发保护：避免同一用户短时间内重复创建话题
const topicCreateInFlight = new Map();
// 管理员权限缓存（实例内）
const adminStatusCache = new Map();

// --- 本地题库 (15条) ---
const LOCAL_QUESTIONS = [
    {"question": "冰融化后会变成什么？", "correct_answer": "水", "incorrect_answers": ["石头", "木头", "火"]},
    {"question": "正常人有几只眼睛？", "correct_answer": "2", "incorrect_answers": ["1", "3", "4"]},
    {"question": "以下哪个属于水果？", "correct_answer": "香蕉", "incorrect_answers": ["白菜", "猪肉", "大米"]},
    {"question": "1 加 2 等于几？", "correct_answer": "3", "incorrect_answers": ["2", "4", "5"]},
    {"question": "5 减 2 等于几？", "correct_answer": "3", "incorrect_answers": ["1", "2", "4"]},
    {"question": "2 乘以 3 等于几？", "correct_answer": "6", "incorrect_answers": ["4", "5", "7"]},
    {"question": "10 加 5 等于几？", "correct_answer": "15", "incorrect_answers": ["10", "12", "20"]},
    {"question": "8 减 4 等于几？", "correct_answer": "4", "incorrect_answers": ["2", "3", "5"]},
    {"question": "在天上飞的交通工具是什么？", "correct_answer": "飞机", "incorrect_answers": ["汽车", "轮船", "自行车"]},
    {"question": "星期一的后面是星期几？", "correct_answer": "星期二", "incorrect_answers": ["星期日", "星期五", "星期三"]},
    {"question": "鱼通常生活在哪里？", "correct_answer": "水里", "incorrect_answers": ["树上", "土里", "火里"]},
    {"question": "我们用什么器官来听声音？", "correct_answer": "耳朵", "incorrect_answers": ["眼睛", "鼻子", "嘴巴"]},
    {"question": "晴朗的天空通常是什么颜色的？", "correct_answer": "蓝色", "incorrect_answers": ["绿色", "红色", "紫色"]},
    {"question": "太阳从哪个方向升起？", "correct_answer": "东方", "incorrect_answers": ["西方", "南方", "北方"]},
    {"question": "小狗发出的叫声通常是？", "correct_answer": "汪汪", "incorrect_answers": ["喵喵", "咩咩", "呱呱"]}
];

// --- 辅助工具函数 ---

// 结构化日志系统
const Logger = {
    /**
     * 记录信息级别日志
     * @param {string} action - 操作名称
     * @param {object} data - 附加数据
     */
    info(action, data = {}) {
        const log = {
            timestamp: new Date().toISOString(),
            level: 'INFO',
            action,
            ...data
        };
        console.log(JSON.stringify(log));
    },

    /**
     * 记录警告级别日志
     * @param {string} action - 操作名称
     * @param {object} data - 附加数据
     */
    warn(action, data = {}) {
        const log = {
            timestamp: new Date().toISOString(),
            level: 'WARN',
            action,
            ...data
        };
        console.warn(JSON.stringify(log));
    },

    /**
     * 记录错误级别日志
     * @param {string} action - 操作名称
     * @param {Error|string} error - 错误对象或消息
     * @param {object} data - 附加数据
     */
    error(action, error, data = {}) {
        const log = {
            timestamp: new Date().toISOString(),
            level: 'ERROR',
            action,
            error: error instanceof Error ? error.message : String(error),
            stack: error instanceof Error ? error.stack : undefined,
            ...data
        };
        console.error(JSON.stringify(log));
    },

    /**
     * 记录调试级别日志
     * @param {string} action - 操作名称
     * @param {object} data - 附加数据
     */
    debug(action, data = {}) {
        const log = {
            timestamp: new Date().toISOString(),
            level: 'DEBUG',
            action,
            ...data
        };
        console.log(JSON.stringify(log));
    }
};

// 加密安全的随机数生成
function secureRandomInt(min, max) {
    const range = max - min;
    const bytes = new Uint32Array(1);
    crypto.getRandomValues(bytes);
    return min + (bytes[0] % range);
}

function secureRandomId(length = 12) {
    const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
    const bytes = new Uint8Array(length);
    crypto.getRandomValues(bytes);
    return Array.from(bytes).map(b => chars[b % chars.length]).join('');
}

// 安全的 JSON 获取
async function safeGetJSON(env, key, defaultValue = null) {
    try {
        const data = await env.TOPIC_MAP.get(key, { type: "json" });
        if (data === null || data === undefined) {
            return defaultValue;
        }
        if (typeof data !== 'object') {
            Logger.warn('kv_invalid_type', { key, type: typeof data });
            return defaultValue;
        }
        return data;
    } catch (e) {
        Logger.error('kv_parse_failed', e, { key });
        return defaultValue;
    }
}

function normalizeTgDescription(description) {
    return (description || "").toString().toLowerCase();
}

function isTopicMissingOrDeleted(description) {
    const desc = normalizeTgDescription(description);
    return desc.includes("thread not found") ||
           desc.includes("topic not found") ||
           desc.includes("message thread not found") ||
           desc.includes("topic deleted") ||
           desc.includes("thread deleted") ||
           desc.includes("forum topic not found") ||
           desc.includes("topic closed permanently");
}

function isTestMessageInvalid(description) {
    const desc = normalizeTgDescription(description);
    return desc.includes("message text is empty") ||
           desc.includes("bad request: message text is empty");
}

async function getOrCreateUserTopicRec(from, key, env, userId) {
    const existing = await safeGetJSON(env, key, null);
    if (existing && existing.thread_id) return existing;

    const inflight = topicCreateInFlight.get(String(userId));
    if (inflight) return await inflight;

    const p = (async () => {
        // 并发下二次确认，避免已被其他请求创建却读到旧值
        const again = await safeGetJSON(env, key, null);
        if (again && again.thread_id) return again;
        return await createTopic(from, key, env, userId);
    })();

    topicCreateInFlight.set(String(userId), p);
    try {
        return await p;
    } finally {
        if (topicCreateInFlight.get(String(userId)) === p) {
            topicCreateInFlight.delete(String(userId));
        }
    }
}

function withMessageThreadId(body, threadId) {
    if (threadId === undefined || threadId === null) return body;
    return { ...body, message_thread_id: threadId };
}

async function probeForumThread(env, expectedThreadId, { userId, reason, doubleCheckOnMissingThreadId = true } = {}) {
    const attemptOnce = async () => {
        const res = await tgCall(env, "sendMessage", {
            chat_id: env.SUPERGROUP_ID,
            message_thread_id: expectedThreadId,
            text: "🔎"
        });

        const actualThreadId = res.result?.message_thread_id;
        const probeMessageId = res.result?.message_id;

        // 尽可能清理探测消息（无论落到哪个话题/General）
        if (res.ok && probeMessageId) {
            try {
                await tgCall(env, "deleteMessage", {
                    chat_id: env.SUPERGROUP_ID,
                    message_id: probeMessageId
                });
            } catch (e) {
                // 删除失败不影响主流程
            }
        }

        if (!res.ok) {
            if (isTopicMissingOrDeleted(res.description)) {
                return { status: "missing", description: res.description };
            }
            if (isTestMessageInvalid(res.description)) {
                return { status: "probe_invalid", description: res.description };
            }
            return { status: "unknown_error", description: res.description };
        }

        // 关键：有些情况下 Telegram 会返回 ok 但不带 message_thread_id（常见于 General）
        if (actualThreadId === undefined || actualThreadId === null) {
            return { status: "missing_thread_id" };
        }

        if (Number(actualThreadId) !== Number(expectedThreadId)) {
            return { status: "redirected", actualThreadId };
        }

        return { status: "ok" };
    };

    const first = await attemptOnce();
    if (first.status !== "missing_thread_id" || !doubleCheckOnMissingThreadId) return first;

    // 二次探测：避免偶发字段缺失导致误判并触发重建
    const second = await attemptOnce();
    if (second.status === "missing_thread_id") {
        Logger.warn('thread_probe_missing_thread_id', { userId, expectedThreadId, reason });
    }
    return second;
}

async function resetUserVerificationAndRequireReverify(env, { userId, userKey, oldThreadId, pendingMsgId, reason }) {
    const resetState=await userSessionCall(env,userId,{action:"reset"});
    if(!resetState.ok) throw new Error("Durable Object verification reset failed");
    // 先重置权威状态，再清理 KV 镜像与本实例缓存。
    forgetVerified(userId);
    await env.TOPIC_MAP.delete(`verified:${userId}`);
    await env.TOPIC_MAP.put(`needs_verify:${userId}`, "1", { expirationTtl: CONFIG.NEEDS_REVERIFY_TTL_SECONDS });
    await env.TOPIC_MAP.delete(`retry:${userId}`);

    if (userKey) {
        await env.TOPIC_MAP.delete(userKey);
    }

    if (oldThreadId !== undefined && oldThreadId !== null) {
        await env.TOPIC_MAP.delete(`thread:${oldThreadId}`);
        await env.TOPIC_MAP.delete(`thread_ok:${oldThreadId}`);
        threadHealthCache.delete(oldThreadId);
    }

    Logger.info('verification_reset_due_to_topic_loss', {
        userId,
        oldThreadId,
        pendingMsgId,
        reason
    });

    await sendVerificationChallenge(userId, env, pendingMsgId || null);
}

function parseAdminIdAllowlist(env) {
    const raw = (env.ADMIN_IDS || "").toString().trim();
    if (!raw) return null;
    const ids = raw.split(/[,;\s]+/g).map(s => s.trim()).filter(Boolean);
    const set = new Set();
    for (const id of ids) {
        const n = Number(id);
        if (!Number.isFinite(n)) continue;
        set.add(String(n));
    }
    return set.size > 0 ? set : null;
}

async function isAdminUser(env, userId) {
    const allowlist = parseAdminIdAllowlist(env);
    if (allowlist && allowlist.has(String(userId))) return true;

    const cacheKey = String(userId);
    const now = Date.now();
    const cached = adminStatusCache.get(cacheKey);
    if (cached && (now - cached.ts < CONFIG.ADMIN_CACHE_TTL_SECONDS * 1000)) {
        return cached.isAdmin;
    }

    const kvKey = `admin:${userId}`;
    const kvVal = await env.TOPIC_MAP.get(kvKey);
    if (kvVal === "1" || kvVal === "0") {
        const isAdmin = kvVal === "1";
        adminStatusCache.set(cacheKey, { ts: now, isAdmin });
        return isAdmin;
    }

    try {
        const res = await tgCall(env, "getChatMember", {
            chat_id: env.SUPERGROUP_ID,
            user_id: userId
        });

        const status = res.result?.status;
        const isAdmin = res.ok && (status === "creator" || status === "administrator");
        await env.TOPIC_MAP.put(kvKey, isAdmin ? "1" : "0", { expirationTtl: CONFIG.ADMIN_CACHE_TTL_SECONDS });
        adminStatusCache.set(cacheKey, { ts: now, isAdmin });
        return isAdmin;
    } catch (e) {
        Logger.warn('admin_check_failed', { userId });
        return false;
    }
}

// 获取所有 KV keys（处理分页）
async function getAllKeys(env, prefix) {
    const allKeys = [];
    let cursor = undefined;

    do {
        const result = await env.TOPIC_MAP.list({ prefix, cursor });
        allKeys.push(...result.keys);
        cursor = result.list_complete ? undefined : result.cursor;
    } while (cursor);

    return allKeys;
}

// Fisher-Yates 洗牌算法
function shuffleArray(arr) {
    const array = [...arr];
    for (let i = array.length - 1; i > 0; i--) {
        const j = secureRandomInt(0, i + 1);
        [array[i], array[j]] = [array[j], array[i]];
    }
    return array;
}

// 生成多步骤数字验证题：随机括号、乘法和加减混合，确保结果为正整数
function generateMathQuestion(mode = "complex") {
    let expression, answer;
    if (mode === "simple") {
        const a = secureRandomInt(1, 20), b = secureRandomInt(1, 20);
        if (secureRandomInt(0, 2) === 0) { expression = a + " + " + b; answer = a + b; }
        else { const high = Math.max(a, b), low = Math.min(a, b); expression = high + " - " + low; answer = high - low; }
    } else {
        const a = secureRandomInt(3, 16), b = secureRandomInt(2, 13), c = secureRandomInt(2, 11), d = secureRandomInt(2, 10);
        switch (secureRandomInt(0, 4)) {
            case 0: expression = a + " + " + b + " × " + c + " - " + d; answer = a + b * c - d; break;
            case 1: expression = "(" + a + " + " + b + ") × " + c + " - " + d; answer = (a + b) * c - d; break;
            case 2: expression = a + " × " + b + " + " + c + " × " + d; answer = a * b + c * d; break;
            default: expression = "(" + a + " + " + b + ") × (" + c + " + " + d + ")"; answer = (a + b) * (c + d); break;
        }
    }
    const offsets = shuffleArray([-9, -5, -2, -1, 1, 2, 5, 9]), wrong = [];
    for (const offset of offsets) { const candidate = answer + offset; if (candidate > 0 && candidate !== answer && !wrong.includes(candidate)) wrong.push(candidate); if (wrong.length === 3) break; }
    return { question: "请计算：" + expression + " = ?", correct_answer: String(answer), incorrect_answers: wrong.map(String) };
}
// 速率限制检查
async function checkRateLimit(userId, env, action = 'message', limit = 20, window = 60) {
    const key = `ratelimit:${action}:${userId}`;
    const countStr = await env.TOPIC_MAP.get(key);
    const count = parseInt(countStr || "0");

    if (count >= limit) {
        return { allowed: false, remaining: 0 };
    }

    await env.TOPIC_MAP.put(key, String(count + 1), { expirationTtl: window });
    return { allowed: true, remaining: limit - count - 1 };
}


async function userSessionCall(env, userId, payload) {
    if (!env.USER_SESSIONS) throw new Error("USER_SESSIONS Durable Object binding is missing");
    const id = env.USER_SESSIONS.idFromName(String(userId));
    const stub = env.USER_SESSIONS.get(id);
    const response = await stub.fetch("https://user-session.internal/", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload)
    });
    if (!response.ok) throw new Error("UserSessionDO request failed: " + response.status);
    return await response.json();
}

export default {
  async fetch(request, env, ctx) {
    // 环境自检
    if (!env.TOPIC_MAP) return new Response("Error: KV 'TOPIC_MAP' not bound.");
    if (!env.BOT_TOKEN) return new Response("Error: BOT_TOKEN not set.");
    if (!env.SUPERGROUP_ID) return new Response("Error: SUPERGROUP_ID not set.");

    // 【修复 #7】规范化环境变量，统一为字符串类型
    const normalizedEnv = {
        ...env,
        SUPERGROUP_ID: String(env.SUPERGROUP_ID),
        BOT_TOKEN: String(env.BOT_TOKEN)
    };

    // 验证 SUPERGROUP_ID 格式
    if (!normalizedEnv.SUPERGROUP_ID.startsWith("-100")) {
        return new Response("Error: SUPERGROUP_ID must start with -100");
    }

    const requestUrl = new URL(request.url);
    normalizedEnv.PUBLIC_BASE_URL = requestUrl.origin;
    if (request.method === "GET" && requestUrl.pathname === "/verify") {
        return await renderVerificationPage(requestUrl.searchParams.get("t"), normalizedEnv);
    }
    if (request.method === "POST" && requestUrl.pathname === "/verify/network") {
        return await handleNetworkCheck(request, normalizedEnv);
    }
    if (request.method === "POST" && requestUrl.pathname === "/verify/submit") {
        return await handleWebVerification(request, normalizedEnv, ctx);
    }

    if (request.method !== "POST") return new Response("OK");

    // 验证 Content-Type
    const contentType = request.headers.get("content-type") || "";
    if (!contentType.includes("application/json")) {
        Logger.warn('invalid_content_type', { contentType });
        return new Response("OK");
    }

    let update;
    try {
      update = await request.json();

      // 验证基本结构
      if (!update || typeof update !== 'object') {
          Logger.warn('invalid_json_structure', { update: typeof update });
          return new Response("OK");
      }
    } catch (e) {
      Logger.error('json_parse_failed', e);
      return new Response("OK");
    }

    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query, normalizedEnv, ctx);
      return new Response("OK");
    }

    const msg = update.message;
    if (!msg) return new Response("OK");

    ctx.waitUntil(flushExpiredMediaGroups(normalizedEnv, Date.now()));

    if (msg.chat && msg.chat.type === "private") {
      try {
        await handlePrivateMessage(msg, normalizedEnv, ctx);
      } catch (e) {
        // 不向用户泄露技术细节
        const errText = `⚠️ 系统繁忙，请稍后再试。`;
        await tgCall(normalizedEnv, "sendMessage", { chat_id: msg.chat.id, text: errText });
        Logger.error('private_message_failed', e, { userId: msg.chat.id });
      }
      return new Response("OK");
    }

    // 【修复 #7】使用字符串比较
    if (msg.chat && String(msg.chat.id) === normalizedEnv.SUPERGROUP_ID) {
        if (msg.forum_topic_closed && msg.message_thread_id) {
            await updateThreadStatus(msg.message_thread_id, true, normalizedEnv);
            return new Response("OK");
        }
        if (msg.forum_topic_reopened && msg.message_thread_id) {
            await updateThreadStatus(msg.message_thread_id, false, normalizedEnv);
            return new Response("OK");
        }
        // 【修复】支持 General 话题和普通话题
        // General 话题的 message_thread_id 可能不存在，或者等于 1
        const text = (msg.text || "").trim();
        const isCommand = !!text && text.startsWith("/");
        if (msg.message_thread_id || isCommand) {
            await handleAdminReply(msg, normalizedEnv, ctx);
            return new Response("OK");
        }
    }

    return new Response("OK");
  },
};

// ---------------- 核心业务逻辑 ----------------


function normalizeAdminSettings(s){
 return {
  linkMode:["off","all","blacklist","whitelist"].includes(s?.linkMode)?s.linkMode:"off",
  violationAction:s?.violationAction==="delete"?"delete":"notify",
  keywordEnabled:s?.keywordEnabled===true,
  verifyMode:s?.verifyMode==="simple"?"simple":"complex"
 };
}
async function getAdminSettings(env){
 const stored=await userSessionCall(env,"__global_admin_settings__",{action:"getSettings"});
 if(stored.settings) return normalizeAdminSettings(stored.settings);
 // 首次迁移：将现有 KV 设置导入 Durable Object，后续以 DO 为唯一权威来源。
 const legacy=normalizeAdminSettings(await safeGetJSON(env,"admin_settings",null));
 const saved=await userSessionCall(env,"__global_admin_settings__",{action:"saveSettings",settings:legacy});
 if(!saved.ok) throw new Error("Unable to initialize admin settings in Durable Object");
 return legacy;
}
async function saveAdminSettings(env,value){
 const normalized=normalizeAdminSettings(value);
 const saved=await userSessionCall(env,"__global_admin_settings__",{action:"saveSettings",settings:normalized});
 if(!saved.ok) throw new Error("Unable to persist admin settings in Durable Object");
 // 保留 KV 镜像，兼容旧版工具与排障；运行时读取以 DO 为准。
 await env.TOPIC_MAP.put("admin_settings",JSON.stringify(normalized));
 return normalized;
}
async function getKeywordList(env){const a=await safeGetJSON(env,"filter:keywords",[]);return Array.isArray(a)?a.filter(x=>typeof x==="string").slice(0,200):[];}
async function writeAdminLog(env,action,data={}){await env.TOPIC_MAP.put("adminlog:"+Date.now()+":"+secureRandomId(6),JSON.stringify({at:new Date().toISOString(),action,...data}),{expirationTtl:2592000});}
async function showAdminSettings(chatId,env,messageId=null,settingsOverride=null){
 const s=settingsOverride||await getAdminSettings(env),m={off:"关闭",all:"全部拦截",blacklist:"黑名单",whitelist:"白名单"};
 const v=s.verifyMode==="simple"?"简单":"复杂",a=s.violationAction==="notify"?"通知":"拦截";
 const rows=[
 [{text:"🔗 链接过滤",callback_data:"adm:linkmode:off"},{text:"当前："+m[s.linkMode],callback_data:"adm:settings"}],
 [{text:"🚨 违规处理",callback_data:"adm:action_toggle"},{text:"当前："+a,callback_data:"adm:settings"}],
 [{text:"🔑 关键词过滤",callback_data:"adm:keyword_toggle"},{text:s.keywordEnabled?"✅ 已开启":"❌ 已关闭",callback_data:"adm:settings"}],
 [{text:"🧩 验证难度",callback_data:"adm:verify_mode:simple"},{text:"当前："+v,callback_data:"adm:settings"}],
 [{text:"🔒 链接：关闭",callback_data:"adm:linkmode:off"},{text:"全部拦截",callback_data:"adm:linkmode:all"}],
 [{text:"黑名单模式",callback_data:"adm:linkmode:blacklist"},{text:"白名单模式",callback_data:"adm:linkmode:whitelist"}],
 [{text:"管理关键词",callback_data:"adm:keywords"},{text:"添加域名规则",callback_data:"adm:domain_add"}],
 [{text:"删除域名规则",callback_data:"adm:domain_remove"}],
 [{text:"验证：简单",callback_data:"adm:verify_mode:simple"},{text:"验证：复杂",callback_data:"adm:verify_mode:complex"}],
 [{text:"返回主菜单",callback_data:"adm:menu"}]
 ];
 const payload={chat_id:chatId,text:"⚙️ 过滤与验证设置\\n\\n请选择要调整的项目：",reply_markup:{inline_keyboard:rows}};
 if(messageId){
  const edited=await tgCall(env,"editMessageText",{...payload,message_id:messageId});
  if(edited.ok || edited.description==="Bad Request: message is not modified") return edited;
  Logger.warn("admin_settings_edit_failed_fallback_send",{chatId,messageId,description:edited.description});
 }
 return await tgCall(env,"sendMessage",payload);
}

async function showKeywordMenu(chatId,env){
 const words=await getKeywordList(env),nl=String.fromCharCode(10);
 const preview=words.length?words.slice(0,15).map((w,i)=>(i+1)+". "+w).join(nl):"暂无关键词";
 const text=["📝 关键词管理","","当前关键词："+words.length+" 个",preview+(words.length>15?nl+"……":""),"","请选择操作："].join(nl);
 return await tgCall(env,"sendMessage",{chat_id:chatId,text,reply_markup:{inline_keyboard:[
 [{text:"➕ 添加关键词",callback_data:"adm:keyword_add"},{text:"➖ 删除关键词",callback_data:"adm:keyword_remove"}],
 [{text:"🔙 返回过滤与验证",callback_data:"adm:settings"},{text:"🏠 主菜单",callback_data:"adm:menu"}]
 ]}});
}
async function showAdminStats(chatId,env){
 const u=await env.TOPIC_MAP.list({prefix:"user:",limit:1000}),v=await env.TOPIC_MAP.list({prefix:"verified:",limit:1000}),b=await env.TOPIC_MAP.list({prefix:"banned:",limit:1000}),l=await env.TOPIC_MAP.list({prefix:"adminlog:",limit:1000});
 let trusted=0;for(const x of v.keys)if(await env.TOPIC_MAP.get(x.name)==="trusted")trusted++;
 const text=["📊 运行统计","", "👥 用户记录："+u.keys.length+(u.list_complete?"":"+"),"✅ 验证记录："+v.keys.length+(v.list_complete?"":"+"),"🌟 永久信任："+trusted,"🚫 封禁记录："+b.keys.length+(b.list_complete?"":"+"),"📜 管理日志："+l.keys.length+(l.list_complete?"":"+")].join("\n");
 return await tgCall(env,"sendMessage",{chat_id:chatId,text,reply_markup:{inline_keyboard:[
 [{text:"📜 查看管理员日志",callback_data:"adm:logs"},{text:"📤 导出用户",callback_data:"adm:export"}],
 [{text:"🔄 刷新统计",callback_data:"adm:stats"}],
 [{text:"🏠 返回主菜单",callback_data:"adm:menu"}]
 ]}});
}

async function sendAdminDocument(chatId,env,filename,content,caption){const f=new FormData();f.append("chat_id",String(chatId));f.append("caption",caption||"");f.append("document",new Blob([content],{type:"text/csv;charset=utf-8"}),filename);const base=(env.API_BASE||"https://api.telegram.org").replace("http://","https://");const r=await fetch(base+"/bot"+env.BOT_TOKEN+"/sendDocument",{method:"POST",body:f});return await r.json();}
async function exportAdminUsers(chatId,env){const rows=[["telegram_uid","topic_title","thread_id","verified","banned"]];let cursor;do{const p=await env.TOPIC_MAP.list({prefix:"user:",cursor,limit:1000});for(const x of p.keys){const id=x.name.slice(5),r=await safeGetJSON(env,x.name,null);rows.push([id,r?.title||"",r?.thread_id||"",await env.TOPIC_MAP.get("verified:"+id)||"",await env.TOPIC_MAP.get("banned:"+id)?"yes":"no"]);if(rows.length>=5001)break;}cursor=rows.length>=5001||p.list_complete?undefined:p.cursor;}while(cursor);const csv="\uFEFF"+rows.map(r=>r.map(v=>'"'+String(v).replace(/"/g,'""')+'"').join(",")).join("\r\n");const res=await sendAdminDocument(chatId,env,"xiaolu_user_export.csv",csv,"导出完成："+(rows.length-1)+" 条，单次最多5000条");if(!res.ok)throw new Error(res.description||"文件发送失败");await writeAdminLog(env,"users_exported",{adminId:chatId,count:rows.length-1});}
async function inspectIncomingMessage(msg,userId,env){const s=await getAdminSettings(env),text=(msg.text||"")+" "+(msg.caption||""),matches=[];if(s.keywordEnabled)for(const w of await getKeywordList(env))if(w&&text.toLowerCase().includes(w.toLowerCase()))matches.push("关键词:"+w);if(s.linkMode!=="off"){const urls=text.split(/\s+/).filter(x=>x.startsWith("http://")||x.startsWith("https://")||x.startsWith("www.")),domains=urls.map(x=>{try{return new URL(x.startsWith("www.")?"https://"+x:x).hostname.toLowerCase().replace(/^www\./,"");}catch{return"";}}).filter(Boolean),rules=await safeGetJSON(env,s.linkMode==="blacklist"?"filter:link_blacklist":"filter:link_whitelist",[]);if(s.linkMode==="all"&&domains.length)matches.push("外部链接");if(s.linkMode==="blacklist"&&domains.some(d=>rules.some(r=>d===r||d.endsWith("."+r))))matches.push("黑名单域名");if(s.linkMode==="whitelist"&&domains.some(d=>!rules.some(r=>d===r||d.endsWith("."+r))))matches.push("非白名单域名");}return{matches:[...new Set(matches)],action:s.violationAction};}

async function sendPrivateAdminHelp(chatId, env) {
 const nl=String.fromCharCode(10);
 const text=["🤖 小鹿包机器人管理面板","","请选择管理分类，按钮会显示当前状态或进入对应功能："].join(nl);
 const reply_markup={inline_keyboard:[
 [{text:"👤 用户查询",callback_data:"adm:info"},{text:"🔄 重置验证",callback_data:"adm:verifyreset"}],
 [{text:"🌟 永久信任",callback_data:"adm:trust"},{text:"🚫 封禁用户",callback_data:"adm:ban"}],
 [{text:"✅ 解除封禁",callback_data:"adm:unban"},{text:"⚙️ 验证与过滤",callback_data:"adm:settings"}],
 [{text:"📊 运行统计",callback_data:"adm:stats"},{text:"📤 导出用户",callback_data:"adm:export"}],
 [{text:"📜 管理员日志",callback_data:"adm:logs"},{text:"🧹 全局清理",callback_data:"adm:cleanup"}],
 [{text:"🔄 刷新面板",callback_data:"adm:menu"}]
 ]};
 return await tgCall(env,"sendMessage",{chat_id:chatId,text,reply_markup});
}

async function handlePrivateAdminCommand(msg, env, ctx) {
    const chatId = msg.chat.id;
    const text = (msg.text || "").trim();
    const parts = text.split(/\s+/);
    let command = (parts[0] || "").split("@")[0].toLowerCase();
    let targetText = parts[1] || "";

    // 按钮操作后的输入：用户 UID、关键词或域名
    if (!text.startsWith("/")) {
        const pending=await env.TOPIC_MAP.get("admin_action:"+msg.from.id);
        if(!pending)return false;
        if(pending==="keyword_add"||pending==="keyword_remove"){
            const word=text.trim().slice(0,50),words=await getKeywordList(env);
            if(!word||word.startsWith("/")){await tgCall(env,"sendMessage",{chat_id:chatId,text:"请输入有效关键词。"});return true;}
            if(pending==="keyword_add"){if(!words.some(x=>x.toLowerCase()===word.toLowerCase()))words.push(word);await env.TOPIC_MAP.put("filter:keywords",JSON.stringify(words.slice(0,200)));}
            else await env.TOPIC_MAP.put("filter:keywords",JSON.stringify(words.filter(x=>x.toLowerCase()!==word.toLowerCase())));
            await writeAdminLog(env,pending,{adminId:msg.from.id,keyword:word});await env.TOPIC_MAP.delete("admin_action:"+msg.from.id);await showKeywordMenu(chatId,env);return true;
        }
        if(pending==="domain_add"||pending==="domain_remove"){
            let domain=text.trim().toLowerCase().replace("https://","").replace("http://","");
            if(domain.startsWith("www."))domain=domain.slice(4);
            domain=domain.split(/[\/:?#\s]/)[0];
            if(!domain||!domain.includes(".")||domain.length>253){await tgCall(env,"sendMessage",{chat_id:chatId,text:"域名格式无效，例如 example.com。"});return true;}
            const settings=await getAdminSettings(env),key=settings.linkMode==="blacklist"?"filter:link_blacklist":"filter:link_whitelist",rules=await safeGetJSON(env,key,[]);
            if(pending==="domain_add"){if(!rules.includes(domain))rules.push(domain);}else{const n=rules.indexOf(domain);if(n>=0)rules.splice(n,1);}
            await env.TOPIC_MAP.put(key,JSON.stringify(rules.slice(0,500)));await writeAdminLog(env,pending,{adminId:msg.from.id,domain,mode:settings.linkMode});
            await env.TOPIC_MAP.delete("admin_action:"+msg.from.id);await showAdminSettings(chatId,env);return true;
        }
        command="/"+pending;targetText=text.trim();await env.TOPIC_MAP.delete("admin_action:"+msg.from.id);
    }

    if (command === "/admin" || command === "/start") {
        await sendPrivateAdminHelp(chatId, env);
        return true;
    }

    if (command === "/cleanup") {
        await tgCall(env, "sendMessage", { chat_id: chatId, text: "🧹 已启动全局清理，结果会发送到管理群的 General 话题。" });
        ctx.waitUntil(handleCleanupCommand(undefined, env));
        return true;
    }

    const targetId = /^\d{5,15}$/.test(targetText) ? Number(targetText) : null;
    if (!targetId || !Number.isSafeInteger(targetId)) {
        await tgCall(env, "sendMessage", {
            chat_id: chatId,
            text: "⚠️ 请提供有效的 Telegram 用户数字 ID。发送 /admin 查看用法。"
        });
        return true;
    }

    const userKey = `user:${targetId}`;
    const userRec = await safeGetJSON(env, userKey, null);

    if (command === "/info") {
        const verifyStatus = await env.TOPIC_MAP.get(`verified:${targetId}`);
        const banStatus = await env.TOPIC_MAP.get(`banned:${targetId}`);
        const audit = await safeGetJSON(env, `verify_audit:${targetId}`, null);
        const auditText = audit
            ? `\n最近验证 IP: ${audit.ip || "未知"}\n验证地区: ${[audit.country, audit.region, audit.city].filter(Boolean).join(" / ") || "未知"}\nASN: ${audit.asn || "未知"}\n验证时间: ${audit.verifiedAt || "未知"}`
            : "";
        const info = [
            "👤 用户信息",
            `UID: ${targetId}`,
            `话题: ${userRec?.title || "尚未创建"}`,
            `Topic ID: ${userRec?.thread_id || "无"}`,
            `验证状态: ${verifyStatus ? (verifyStatus === "trusted" ? "🌟 永久信任" : "✅ 已验证") : "❌ 未验证"}`,
            `封禁状态: ${banStatus ? "🚫 已封禁" : "✅ 正常"}`
        ].join(String.fromCharCode(10)) + auditText;
        await tgCall(env, "sendMessage", { chat_id: chatId, text: info });
        return true;
    }

    if (command === "/verifyreset") {
        await env.TOPIC_MAP.delete(`verified:${targetId}`);
        forgetVerified(targetId);
        await env.TOPIC_MAP.delete(`last_activity:${targetId}`);
        await env.TOPIC_MAP.delete(`needs_verify:${targetId}`);
        await tgCall(env, "sendMessage", {
            chat_id: chatId,
            text: `✅ 已清除用户 ${targetId} 的验证状态。该用户下次发送消息时需要重新完成验证。`
        });
        Logger.info("admin_private_reset_user_verification", { adminId: msg.from.id, userId: targetId });
        return true;
    }

    if (command === "/trust") {
        await env.TOPIC_MAP.put(`verified:${targetId}`, "trusted");
        rememberVerified(targetId,"trusted");
        await env.TOPIC_MAP.delete(`needs_verify:${targetId}`);
        await env.TOPIC_MAP.delete(`last_activity:${targetId}`);
        await tgCall(env, "sendMessage", { chat_id: chatId, text: `🌟 已将用户 ${targetId} 设置为永久信任。` });
        Logger.info("admin_private_trust_user", { adminId: msg.from.id, userId: targetId });
        return true;
    }

    if (command === "/ban") {
        await env.TOPIC_MAP.put(`banned:${targetId}`, "1");
        await tgCall(env, "sendMessage", { chat_id: chatId, text: `🚫 已封禁用户 ${targetId}。` });
        Logger.info("admin_private_ban_user", { adminId: msg.from.id, userId: targetId });
        return true;
    }

    if (command === "/unban") {
        await env.TOPIC_MAP.delete(`banned:${targetId}`);
        await tgCall(env, "sendMessage", { chat_id: chatId, text: `✅ 已解除用户 ${targetId} 的封禁。` });
        Logger.info("admin_private_unban_user", { adminId: msg.from.id, userId: targetId });
        return true;
    }

    if (command.startsWith("/")) {
        await tgCall(env, "sendMessage", { chat_id: chatId, text: "ℹ️ 未知管理指令。发送 /admin 查看可用指令。" });
        return true;
    }

    return false;
}

async function handlePrivateMessage(msg, env, ctx) {
  const userId = msg.chat.id;
  const key = `user:${userId}`;

  // 管理员私聊管理入口：只接受 allowlist / 群管理员身份校验通过的 Telegram 用户
  if (msg.from?.id && await isAdminUser(env, msg.from.id)) {
      const handled = await handlePrivateAdminCommand(msg, env, ctx);
      if (handled) return;
  }

  // 速率限制检查
  const rateLimit = await checkRateLimit(userId, env, 'message', CONFIG.RATE_LIMIT_MESSAGE, CONFIG.RATE_LIMIT_WINDOW);
  if (!rateLimit.allowed) {
      await tgCall(env, "sendMessage", {
          chat_id: userId,
          text: "⚠️ 发送过于频繁，请稍后再试。"
      });
      return;
  }

  // 拦截普通用户发送的指令
  if (msg.text && msg.text.startsWith("/") && msg.text.trim() !== "/start") {
      return;
  }

  const isBanned = await env.TOPIC_MAP.get(`banned:${userId}`);
  if (isBanned) return;

  const verified = await getVerifiedStatus(env,userId);
  const activityKey = `last_activity:${userId}`;
  const lastActivity = Number(await env.TOPIC_MAP.get(activityKey) || "0");
  const sessionGate = await userSessionCall(env,userId,{
      action:"gate",
      messageId:msg.message_id,
      verifiedStatus:verified || "",
      lastActivity,
      inactivitySeconds:CONFIG.INACTIVITY_REVERIFY_SECONDS
  });

  if (!sessionGate.allow) {
      if (sessionGate.challenge) {
          const isStart = msg.text && msg.text.trim() === "/start";
          await sendVerificationChallenge(userId,env,isStart?null:msg.message_id,msg.from);
      }
      return;
  }

  if (verified !== "trusted") {
      await env.TOPIC_MAP.put(activityKey,String(Date.now()),{
          expirationTtl:CONFIG.VERIFIED_EXPIRE_SECONDS
      });
  }

  const fr=await inspectIncomingMessage(msg,userId,env);
  if(fr.matches.length){const rec=await safeGetJSON(env,key,null);if(fr.action==="delete"){await tgCall(env,"sendMessage",{chat_id:userId,text:"⚠️ 消息命中过滤规则，未转发给管理员。"});await writeAdminLog(env,"message_filtered",{userId,matches:fr.matches});return;}const warning="⚠️ 内容过滤提醒：该用户消息命中规则（"+fr.matches.slice(0,5).join("、")+"），原消息仍会转发，请管理员留意。";await tgCall(env,"sendMessage",rec?.thread_id?{chat_id:env.SUPERGROUP_ID,message_thread_id:rec.thread_id,text:warning}:{chat_id:env.SUPERGROUP_ID,text:"UID "+userId+"："+warning});await writeAdminLog(env,"message_flagged",{userId,matches:fr.matches});}
  await replayPendingMessages(userId,msg.from,env,ctx);
  let ok = false;
  try {
      ok = await forwardToTopic(msg,userId,key,env,ctx);
  } catch (error) {
      Logger.error("user_message_delivery_failed", error, { userId, messageId: msg.message_id });
      await writeAdminLog(env,"user_message_forward_failed",{userId,messageId:msg.message_id,error:String(error?.message||error)});
      await tgCall(env,"sendMessage",{chat_id:userId,text:"⚠️ 消息暂未送达管理员，请稍后重试。"});
      return;
  }
  await writeAdminLog(env,ok?"user_message_forwarded":"user_message_forward_failed",{userId,messageId:msg.message_id});
  if (msg.media_group_id) return;
  if (ok === true) await tgCall(env,"sendMessage",{chat_id:userId,text:"✅ 消息已送达管理员。"});
  else await tgCall(env,"sendMessage",{chat_id:userId,text:"⚠️ 消息暂未送达管理员。可能需要重新验证，或当前对话暂不可用。"});
}

async function forwardToTopic(msg, userId, key, env, ctx, afterVerification = false) {
    // 并发兜底：如果已被标记为需要重新验证，直接发起验证并暂停转发/建话题
    const needsVerify = await env.TOPIC_MAP.get(`needs_verify:${userId}`);
    if (needsVerify && !afterVerification) {
        await sendVerificationChallenge(userId, env, msg.message_id || null, msg.from);
        return false;
    }

    // 【修复 #4】使用安全的 JSON 解析
    let rec = await safeGetJSON(env, key, null);

    if (rec && rec.closed) {
        await tgCall(env, "sendMessage", { chat_id: userId, text: "🚫 当前对话已被管理员关闭。" });
        return false;
    }

    // 【修复 #5】重试计数器，防止无限循环
    const retryKey = `retry:${userId}`;
    let retryCount = parseInt(await env.TOPIC_MAP.get(retryKey) || "0");

    if (retryCount > CONFIG.MAX_RETRY_ATTEMPTS) {
        await tgCall(env, "sendMessage", {
            chat_id: userId,
            text: "❌ 系统繁忙，请稍后再试。"
        });
        await env.TOPIC_MAP.delete(retryKey);
        return;
    }

    if (!rec || !rec.thread_id) {
        rec = await getOrCreateUserTopicRec(msg.from, key, env, userId);
        if (!rec || !rec.thread_id) {
            throw new Error("创建话题失败");
        }
    }

    // 补建 thread->user 映射（兼容旧数据）
    if (rec && rec.thread_id) {
        const mappedUser = await env.TOPIC_MAP.get(`thread:${rec.thread_id}`);
        if (!mappedUser) {
            await env.TOPIC_MAP.put(`thread:${rec.thread_id}`, String(userId));
        }
    }

    // 【修复1】验证话题是否仍然存在（带缓存，降低探测频率）
    // 当话题被删除后，KV中的thread_id仍然存在，但实际话题已不可用
    // 验证成功后的暂存消息回放：跳过可能误判有效话题的探测流程，
    // 直接以 Telegram 实际转发结果判断是否送达。
    if (rec && rec.thread_id && !afterVerification) {
        const cacheKey = rec.thread_id;
        const now = Date.now();
        const cached = threadHealthCache.get(cacheKey);
        const withinTTL = cached && (now - cached.ts < CONFIG.THREAD_HEALTH_TTL_MS);

        if (!withinTTL) {
            // 跨节点缓存：避免由于 Workers 多 PoP 导致每次都做健康探测
            const kvHealthKey = `thread_ok:${rec.thread_id}`;
            const kvHealthOk = await env.TOPIC_MAP.get(kvHealthKey);
            if (kvHealthOk === "1") {
                threadHealthCache.set(cacheKey, { ts: now, ok: true });
            } else {
            const probe = await probeForumThread(env, rec.thread_id, { userId, reason: "health_check" });

            if (probe.status === "redirected" || probe.status === "missing" || probe.status === "missing_thread_id") {
                    await resetUserVerificationAndRequireReverify(env, {
                        userId,
                        userKey: key,
                        oldThreadId: rec.thread_id,
                        pendingMsgId: msg.message_id,
                        reason: `health_check:${probe.status}`
                    });
                    return false;
            } else if (probe.status === "probe_invalid") {
                Logger.warn('topic_health_probe_invalid_message', {
                    userId,
                    threadId: rec.thread_id,
                    errorDescription: probe.description
                });

                // 仍然设置短 TTL，避免每条消息都探测（并误触发重建）
                threadHealthCache.set(cacheKey, { ts: now, ok: true });
                await env.TOPIC_MAP.put(kvHealthKey, "1", { expirationTtl: Math.ceil(CONFIG.THREAD_HEALTH_TTL_MS / 1000) });
            } else if (probe.status === "unknown_error") {
                Logger.warn('topic_test_failed_unknown', {
                    userId,
                    threadId: rec.thread_id,
                    errorDescription: probe.description
                });
            } else {
                await env.TOPIC_MAP.delete(retryKey);
                threadHealthCache.set(cacheKey, { ts: now, ok: true });
                await env.TOPIC_MAP.put(kvHealthKey, "1", { expirationTtl: Math.ceil(CONFIG.THREAD_HEALTH_TTL_MS / 1000) });
            }
            }
        }
    }

    if (msg.media_group_id) {
        await handleMediaGroup(msg, env, ctx, {
            direction: "p2t",
            targetChat: env.SUPERGROUP_ID,
            threadId: rec.thread_id
        });
        return true;
    }

    const res = await tgCall(env, "forwardMessage", {
        chat_id: env.SUPERGROUP_ID,
        from_chat_id: userId,
        message_id: msg.message_id,
        message_thread_id: rec.thread_id,
    });

    // 检测 Telegram 静默重定向到 General 的情况
    const resThreadId = res.result?.message_thread_id;
    if (res.ok && resThreadId !== undefined && resThreadId !== null && Number(resThreadId) !== Number(rec.thread_id)) {
        Logger.warn('forward_redirected_to_general', {
            userId,
            expectedThreadId: rec.thread_id,
            actualThreadId: resThreadId
        });

        // 删除误投到 General 的消息
        if (res.result?.message_id) {
            try {
                await tgCall(env, "deleteMessage", {
                    chat_id: env.SUPERGROUP_ID,
                    message_id: res.result.message_id
                });
            } catch (e) {
                // 删除失败不影响重发
            }
        }
        await resetUserVerificationAndRequireReverify(env, {
            userId,
            userKey: key,
            oldThreadId: rec.thread_id,
            pendingMsgId: msg.message_id,
            reason: "forward_redirected_to_general"
        });
        return false;
    }

    // 兜底：部分情况下 Telegram 返回 ok 但不带 message_thread_id（可能已落入 General）
    if (res.ok && !afterVerification && (resThreadId === undefined || resThreadId === null)) {
        const probe = await probeForumThread(env, rec.thread_id, { userId, reason: "forward_result_missing_thread_id" });
        if (probe.status !== "ok") {
            Logger.warn('forward_suspected_redirect_or_missing', {
                userId,
                expectedThreadId: rec.thread_id,
                probeStatus: probe.status,
                probeDescription: probe.description
            });

            // 尽量删除误投消息（通常在 General）
            if (res.result?.message_id) {
                try {
                    await tgCall(env, "deleteMessage", {
                        chat_id: env.SUPERGROUP_ID,
                        message_id: res.result.message_id
                    });
                } catch (e) {
                    // 删除失败不影响重发
                }
            }
            await resetUserVerificationAndRequireReverify(env, {
                userId,
                userKey: key,
                oldThreadId: rec.thread_id,
                pendingMsgId: msg.message_id,
                reason: `forward_missing_thread_id:${probe.status}`
            });
            return false;
        }
    }

    // 【修复2】增强错误处理，双重保险
    // 如果上面的测试没有捕获到，这里再次检测
    if (!res.ok) {
        const desc = normalizeTgDescription(res.description);
        if (isTopicMissingOrDeleted(desc)) {
            Logger.warn('forward_failed_topic_missing', {
                userId,
                threadId: rec.thread_id,
                errorDescription: res.description
            });
            await resetUserVerificationAndRequireReverify(env, {
                userId,
                userKey: key,
                oldThreadId: rec.thread_id,
                pendingMsgId: msg.message_id,
                reason: "forward_failed_topic_missing"
            });
            return false;
        }

        if (desc.includes("chat not found")) throw new Error(`群组ID错误: ${env.SUPERGROUP_ID}`);
        if (desc.includes("not enough rights")) throw new Error("机器人权限不足 (需 Manage Topics)");

        // 如果 forwardMessage 失败，尝试 copyMessage；两者都失败时必须抛错，
        // 让验证后的暂存消息保留为未完成状态，避免被错误标记为已转发。
        const fallback = await tgCall(env, "copyMessage", {
            chat_id: env.SUPERGROUP_ID,
            from_chat_id: userId,
            message_id: msg.message_id,
            message_thread_id: rec.thread_id
        });
        if (!fallback.ok) {
            Logger.error('message_forward_fallback_failed', fallback.description || 'unknown error', {
                userId, messageId: msg.message_id, threadId: rec.thread_id
            });
            throw new Error(`消息转发失败: ${fallback.description || '未知错误'}`);
        }
        return true;
    }

    return true;
}

// 验证后主动回放暂存消息，并将未送达项目保存在 KV 中，避免网页验证成功后丢失。
async function replayPendingMessages(userId, telegramUser, env, ctx) {
    const pendingKey = `pending:${userId}`;
    const saved = await safeGetJSON(env, pendingKey, null);
    const ids = Array.isArray(saved?.ids) ? saved.ids.slice(-CONFIG.PENDING_MAX_MESSAGES) : [];
    if (ids.length === 0) return { forwarded: 0, failed: 0 };

    const sender = telegramUser || saved.telegramUser || {
        id: userId,
        first_name: "Telegram User"
    };
    const remaining = [];
    let forwardedCount = 0;
    let failedCount = 0;

    for (const messageId of ids) {
        if (!messageId) continue;
        const forwardedKey = `forwarded:${userId}:${messageId}`;
        if (await env.TOPIC_MAP.get(forwardedKey)) continue;

        const fakeMsg = {
            message_id: messageId,
            chat: { id: userId, type: "private" },
            from: sender
        };

        try {
            const delivered = await forwardToTopic(
                fakeMsg, userId, `user:${userId}`, env, ctx, true
            );
            if (delivered === true) {
                await env.TOPIC_MAP.put(forwardedKey, "1", { expirationTtl: 86400 });
                forwardedCount++;
            } else {
                remaining.push(messageId);
                failedCount++;
                Logger.warn("pending_message_not_forwarded", { userId, messageId });
            }
        } catch (error) {
            remaining.push(messageId);
            failedCount++;
            Logger.error("pending_message_forward_failed", error, { userId, messageId });
        }
    }

    if (remaining.length > 0) {
        await env.TOPIC_MAP.put(pendingKey, JSON.stringify({
            ids: remaining,
            telegramUser: sender
        }), { expirationTtl: 86400 });
    } else {
        await env.TOPIC_MAP.delete(pendingKey);
    }

    Logger.info("pending_message_replay_finished", {
        userId, forwardedCount, failedCount, remainingCount: remaining.length
    });
    return { forwarded: forwardedCount, failed: failedCount };
}

async function sendAdminHelp(env, threadId) {
  const helpText = [
      "📖 **小鹿包机器人管理帮助**", "",
      "🌐 **公共管理入口**",
      "/panel - 在 General 中创建或打开独立管理话题",
      "/help - 显示本帮助",
      "/cleanup - 清理已删除话题的用户数据", "",
      "👥 **用户话题内指令**",
      "/close - 关闭当前用户对话",
      "/open - 重新开启当前用户对话",
      "/trust - 将当前用户设为永久信任",
      "/reset 或 /verifyreset - 清除验证状态，下次发消息需重新验证",
      "/ban - 封禁当前用户",
      "/unban - 解封当前用户",
      "/info - 查看当前用户信息", "",
      "💡 用户管理指令必须在对应用户的话题内执行；公共管理话题用于查看帮助和执行全局清理。"
  ].join(String.fromCharCode(10));
  return await tgCall(env, "sendMessage", withMessageThreadId({
      chat_id: env.SUPERGROUP_ID, text: helpText, parse_mode: "Markdown"
  }, threadId));
}

async function handleAdminReply(msg, env, ctx) {
  const threadId = msg.message_thread_id;
  const text = (msg.text || "").trim();
  const senderId = msg.from?.id;

  // 仅允许管理员在群内操作与回信，防止任意群成员向用户私聊注入消息
  if (!senderId || !(await isAdminUser(env, senderId))) {
      return;
  }

  // 独立公共管理入口：在 General 中发送 /panel，自动创建或打开管理话题
  if (text === "/panel") {
      let panelThreadId = await env.TOPIC_MAP.get("admin_panel_thread");
      if (panelThreadId) {
          const probe = await tgCall(env, "sendMessage", {
              chat_id: env.SUPERGROUP_ID,
              message_thread_id: Number(panelThreadId),
              text: "📌 管理面板已存在。"
          });
          if (probe.ok) {
              await sendAdminHelp(env, Number(panelThreadId));
              return;
          }
          await env.TOPIC_MAP.delete("admin_panel_thread");
      }
      const created = await tgCall(env, "createForumTopic", {
          chat_id: env.SUPERGROUP_ID, name: "🤖 机器人管理"
      });
      if (!created.ok) {
          await tgCall(env, "sendMessage", withMessageThreadId({
              chat_id: env.SUPERGROUP_ID,
              text: "❌ 创建管理话题失败：" + (created.description || "未知错误")
          }, threadId));
          return;
      }
      panelThreadId = String(created.result.message_thread_id);
      await env.TOPIC_MAP.put("admin_panel_thread", panelThreadId);
      await sendAdminHelp(env, Number(panelThreadId));
      await tgCall(env, "sendMessage", withMessageThreadId({
          chat_id: env.SUPERGROUP_ID,
          text: "✅ 已创建独立的“机器人管理”话题。"
      }, threadId));
      Logger.info("admin_panel_created", { adminId: senderId, threadId: panelThreadId });
      return;
  }

  // 公共管理话题不对应普通用户，单独处理全局指令
  const adminPanelThreadId = await env.TOPIC_MAP.get("admin_panel_thread");
  if (adminPanelThreadId && Number(threadId) === Number(adminPanelThreadId)) {
      if (text === "/help" || text === "/start") {
          await sendAdminHelp(env, Number(threadId));
          return;
      }
      if (text === "/cleanup") {
          ctx.waitUntil(handleCleanupCommand(Number(threadId), env));
          return;
      }
      if (text.startsWith("/")) {
          await tgCall(env, "sendMessage", {
              chat_id: env.SUPERGROUP_ID,
              message_thread_id: Number(threadId),
              text: "ℹ️ 需要操作具体用户时，请进入该用户的话题执行对应指令。发送 /help 查看帮助。"
          });
          return;
      }
  }

  // 【修复】允许在任何话题执行 /cleanup 命令
  if (text === "/cleanup") {
      // /cleanup 可能处理较久，使用 waitUntil 防止 webhook 请求超时导致“卡住”
      ctx.waitUntil(handleCleanupCommand(threadId, env));
      return;
  }

  // 优先通过 thread 映射快速反查用户，缺失时再降级全量扫描
  let userId = null;
  const mappedUser = await env.TOPIC_MAP.get(`thread:${threadId}`);
  if (mappedUser) {
      userId = Number(mappedUser);
  } else {
      const allKeys = await getAllKeys(env, "user:");
      for (const { name } of allKeys) {
          const rec = await safeGetJSON(env, name, null);
          if (rec && Number(rec.thread_id) === Number(threadId)) {
              userId = Number(name.slice(5));
              break;
          }
      }
  }

  // 如果找不到用户，说明可能是在普通话题，或者数据丢失，直接返回
  if (!userId) return; 

  // --- 指令区域 ---

  if (text === "/help") {
      await sendAdminHelp(env, threadId);
      return;
  }

  if (text === "/close") {
      const key = `user:${userId}`;
      let rec = await safeGetJSON(env, key, null);
      if (rec) {
          rec.closed = true;
          await env.TOPIC_MAP.put(key, JSON.stringify(rec));
          await tgCall(env, "closeForumTopic", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId });
          await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: "🚫 **对话已强制关闭**", parse_mode: "Markdown" });
      }
      return;
  }

  if (text === "/open") {
      const key = `user:${userId}`;
      let rec = await safeGetJSON(env, key, null);
      if (rec) {
          rec.closed = false;
          await env.TOPIC_MAP.put(key, JSON.stringify(rec));
          await tgCall(env, "reopenForumTopic", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId });
          await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: "✅ **对话已恢复**", parse_mode: "Markdown" });
      }
      return;
  }

  if (text === "/reset" || text === "/verifyreset") {
      await env.TOPIC_MAP.delete(`verified:${userId}`);
      await env.TOPIC_MAP.delete(`last_activity:${userId}`);
      await env.TOPIC_MAP.delete(`needs_verify:${userId}`);
      await tgCall(env, "sendMessage", {
          chat_id: env.SUPERGROUP_ID,
          message_thread_id: threadId,
          text: "🔄 **验证已清除**\n该用户下次发送消息时必须重新完成网页人机验证。\n指令：/verifyreset",
          parse_mode: "Markdown"
      });
      Logger.info("admin_reset_user_verification", { adminId: senderId, userId });
      return;
  }

  if (text === "/trust") {
      await env.TOPIC_MAP.put(`verified:${userId}`, "trusted");
      rememberVerified(userId,"trusted");
      await env.TOPIC_MAP.delete(`needs_verify:${userId}`);
      await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: "🌟 **已设置永久信任**", parse_mode: "Markdown" });
      return;
  }

  if (text === "/ban") {
      await env.TOPIC_MAP.put(`banned:${userId}`, "1");
      await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: "🚫 **用户已封禁**", parse_mode: "Markdown" });
      return;
  }

  if (text === "/unban") {
      await env.TOPIC_MAP.delete(`banned:${userId}`);
      await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: "✅ **用户已解封**", parse_mode: "Markdown" });
      return;
  }

  if (text === "/info") {
      const userKey = `user:${userId}`;
      const userRec = await safeGetJSON(env, userKey, null);
      const verifyStatus = await env.TOPIC_MAP.get(`verified:${userId}`);
      const banStatus = await env.TOPIC_MAP.get(`banned:${userId}`);

      const info = `👤 **用户信息**\nUID: \`${userId}\`\nTopic ID: \`${threadId}\`\n话题标题: ${userRec?.title || "未知"}\n验证状态: ${verifyStatus ? (verifyStatus === 'trusted' ? '🌟 永久信任' : '✅ 已验证') : '❌ 未验证'}\n封禁状态: ${banStatus ? '🚫 已封禁' : '✅ 正常'}\nLink: [点击私聊](tg://user?id=${userId})`;
      await tgCall(env, "sendMessage", { chat_id: env.SUPERGROUP_ID, message_thread_id: threadId, text: info, parse_mode: "Markdown" });
      return;
  }

  // 转发管理员消息给用户
  if (msg.media_group_id) {
    await handleMediaGroup(msg, env, ctx, { direction: "t2p", targetChat: userId, threadId: undefined });
    return;
  }
  await tgCall(env, "copyMessage", { chat_id: userId, from_chat_id: env.SUPERGROUP_ID, message_id: msg.message_id });
}

// ---------------- 验证模块 (纯本地) ----------------

async function sendVerificationChallenge(userId, env, pendingMsgId, telegramUser = null) {
    const existing = await env.TOPIC_MAP.get(`user_challenge:${userId}`);
    if (existing) {
        const state = await safeGetJSON(env, `webchal:${existing}`, null);
        if (state && String(state.userId) === String(userId) && state.verifyMode !== "image") {
            if (pendingMsgId) {
                const ids = Array.isArray(state.pending_ids) ? state.pending_ids.slice() : [];
                if (!ids.includes(pendingMsgId)) ids.push(pendingMsgId);
                state.pending_ids = ids.slice(-CONFIG.PENDING_MAX_MESSAGES);
            }
            if (telegramUser) state.telegramUser = telegramUser;
            await env.TOPIC_MAP.put(`webchal:${existing}`, JSON.stringify(state), { expirationTtl: CONFIG.VERIFY_EXPIRE_SECONDS });
            return;
        }
        // 清理旧版图片验证挑战，重新生成数学验证题
        await env.TOPIC_MAP.delete(`webchal:${existing}`);
        await env.TOPIC_MAP.delete(`user_challenge:${userId}`);
    }

    const limit = await checkRateLimit(userId, env, 'verify', CONFIG.RATE_LIMIT_VERIFY, 300);
    if (!limit.allowed) {
        await tgCall(env, "sendMessage", { chat_id: userId, text: "⚠️ 验证请求过于频繁，请5分钟后再试。" });
        return;
    }

    const settings = await getAdminSettings(env);
    const q = generateMathQuestion(settings.verifyMode);
    const options = shuffleArray([...q.incorrect_answers, q.correct_answer]);
    const token = secureRandomId(32);
    const state = {
        userId, question: q.question, options, verifyMode: settings.verifyMode,
        answerIndex: options.indexOf(q.correct_answer),
        answerIndexes: null,
        pending_ids: pendingMsgId ? [pendingMsgId] : [],
        telegramUser: telegramUser || null, attempts: 0,
        createdAt: new Date().toISOString()
    };
    await env.TOPIC_MAP.put(`webchal:${token}`, JSON.stringify(state), { expirationTtl: CONFIG.VERIFY_EXPIRE_SECONDS });
    await env.TOPIC_MAP.put(`user_challenge:${userId}`, token, { expirationTtl: CONFIG.VERIFY_EXPIRE_SECONDS });

    const verifyUrl = `${env.PUBLIC_BASE_URL}/verify?t=${encodeURIComponent(token)}`;
    await tgCall(env, "sendMessage", {
        chat_id: userId,
        text: "🛡️ 请打开下方网页完成安全验证。验证通过后即可继续发送消息。\n\n",
        reply_markup: { inline_keyboard: [[{ text: "🌐 打开网页验证", url: verifyUrl }]] }
    });
    Logger.info('web_verification_sent', { userId, pendingCount: state.pending_ids.length });
}

function htmlEscape(value) {
    return String(value ?? "").replace(/[&<>"']/g, ch => ({
        "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
    }[ch]));
}

async function renderVerificationPage(token, env) {
    if (!token || !/^[a-z0-9]{32}$/.test(token)) {
        return new Response("验证链接无效或已过期，请返回 Telegram 重新发送消息。", { status: 400, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }
    const state = await safeGetJSON(env, `webchal:${token}`, null);
    if (!state) {
        return new Response("验证链接已过期，请返回 Telegram 重新发送消息。", { status: 410, headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" } });
    }
    const imageMode = state.verifyMode === "image";
    const options = state.options.map((v, i) => imageMode
        ? `<button type="button" class="choice image-choice" data-index="${i}" aria-pressed="false"><img class="tile-photo" src="${htmlEscape(v.image)}" alt="图片选项 ${i+1}" loading="eager" decoding="async" referrerpolicy="no-referrer"><span class="tile-check" aria-hidden="true">✓</span></button>`
        : `<button type="button" class="choice" data-index="${i}">${htmlEscape(v)}</button>`).join("");
    const submitMarkup = imageMode ? `<button type="button" id="submit-image" class="submit">确认选择</button>` : "";
    const page = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="referrer" content="no-referrer"><title>安全验证</title>
<style>*{box-sizing:border-box}body{margin:0;min-height:100vh;background:#f3f6fb;color:#172033;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;display:grid;place-items:center;padding:20px}.card{width:min(100%,440px);background:#fff;border:1px solid #e4e9f1;border-radius:20px;padding:28px;box-shadow:0 12px 36px #1d355710}h1{font-size:23px;margin:0 0 8px}.sub{color:#667085;font-size:14px;line-height:1.6;margin:0 0 22px}.question{font-size:18px;font-weight:650;margin:18px 0}.choices{display:grid;grid-template-columns:1fr 1fr;gap:10px}.choice{border:1px solid #d8deea;background:#fff;border-radius:12px;padding:14px 10px;font-size:15px;cursor:pointer;color:#172033}.choice:hover{border-color:#3478f6;background:#f5f8ff}.choice:disabled{opacity:.6;cursor:wait}.image-choice{min-height:104px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:5px}.tile-photo{display:block;width:100%;height:104px;object-fit:cover;border-radius:8px;background:#eef1f5}.tile-check{display:none;position:absolute;right:8px;top:8px;width:25px;height:25px;border-radius:50%;background:#2563eb;color:#fff;align-items:center;justify-content:center;font-weight:700}.image-choice{position:relative;padding:7px}.image-choice.selected{border:2px solid #3478f6;background:#eef4ff}.image-choice.selected .tile-check{display:flex}.submit{width:100%;margin-top:14px;border:0;border-radius:12px;padding:14px;background:#2563eb;color:#fff;font-size:16px;font-weight:650;cursor:pointer}.submit:disabled{opacity:.6}.notice{font-size:12px;line-height:1.6;color:#667085;background:#f7f8fa;padding:12px;border-radius:10px;margin-top:20px}#status{margin-top:16px;font-size:14px;min-height:22px;color:#475467}</style></head><body><main class="card"><h1>🛡️ 人机安全验证</h1><p class="sub">请回答下面的问题，以确认你是真实用户。</p><div class="question">${htmlEscape(state.question)}</div><div class="choices">${options}</div>${submitMarkup}<div id="status" role="status"></div></main>
<script>
(()=>{const token=${JSON.stringify(token)};async function webrtc(){const result={supported:typeof RTCPeerConnection!=="undefined",publicIps:[],localIps:[],candidateTypes:[],completed:false};if(!result.supported)return result;let pc;try{pc=new RTCPeerConnection({iceServers:[{urls:"stun:stun.l.google.com:19302"}]});pc.createDataChannel("probe");pc.onicecandidate=e=>{if(!e.candidate){result.completed=true;return;}const s=e.candidate.candidate||"";const m=s.match(/(?:\d{1,3}\.){3}\d{1,3}|[0-9a-fA-F:]{3,}/g)||[];const ip=m.find(x=>x.includes(".")||x.includes(":"));const type=(s.match(/ typ (host|srflx|relay|prflx)/)||[])[1];if(type)result.candidateTypes.push(type);if(ip){if(/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|127\.|169\.254\.)/.test(ip)||/^(fc|fd|fe80)/i.test(ip))result.localIps.push(ip);else if(type==="srflx")result.publicIps.push(ip);}};await pc.setLocalDescription(await pc.createOffer());await Promise.race([new Promise(resolve=>{pc.onicegatheringstatechange=()=>{if(pc.iceGatheringState==="complete"){result.completed=true;resolve();}};}),timeout(4500).catch(()=>{})]);}catch(e){}finally{if(pc)pc.close();}result.publicIps=unique(result.publicIps).slice(0,8);result.localIps=unique(result.localIps).slice(0,8);result.candidateTypes=unique(result.candidateTypes);return result;}
(async()=>{const rtc=await webrtc();try{await fetch("/verify/network",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({token,report:{webrtc:rtc}}),keepalive:true});}catch(e){}})();})();
</script>
<script>const token=${JSON.stringify(token)};const imageMode=${imageMode};const statusEl=document.getElementById('status');let submitting=false;const selected=new Set();
async function submitAnswer(payload){if(submitting)return;submitting=true;document.querySelectorAll('.choice').forEach(b=>b.disabled=true);const submit=document.getElementById('submit-image');if(submit)submit.disabled=true;statusEl.textContent='正在验证…';try{const response=await fetch('/verify/submit',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(Object.assign({token},payload))});const result=await response.json();if(response.ok&&result.ok){const card=document.querySelector('.card');card.innerHTML='';const icon=document.createElement('div');icon.textContent='✓';icon.style.cssText='width:64px;height:64px;border-radius:50%;background:#e8f7ee;color:#16834a;display:grid;place-items:center;font-size:36px;font-weight:700;margin:4px auto 18px';const title=document.createElement('h1');title.textContent='验证成功！';title.style.textAlign='center';const message=document.createElement('p');message.className='sub';message.textContent='恭喜你已通过人机验证，账号验证状态已生效。';message.style.textAlign='center';const tip=document.createElement('div');tip.className='notice';tip.textContent='现在可以关闭此页面，返回 Telegram 继续发送消息。验证结果已通知机器人，验证期间暂存的消息也会按规则继续处理。';tip.style.textAlign='center';card.append(icon,title,message,tip);return;}statusEl.textContent=result.error||'验证失败，请重试。';}catch(e){statusEl.textContent='网络异常，请稍后重试。';}submitting=false;document.querySelectorAll('.choice').forEach(b=>b.disabled=false);if(submit)submit.disabled=false;}
document.querySelectorAll('.choice').forEach(button=>button.addEventListener('click',()=>{if(imageMode){const i=Number(button.dataset.index);if(selected.has(i)){selected.delete(i);button.classList.remove('selected');button.setAttribute('aria-pressed','false');}else{selected.add(i);button.classList.add('selected');button.setAttribute('aria-pressed','true');}}else{submitAnswer({answer:Number(button.dataset.index)});}}));
const imageSubmit=document.getElementById('submit-image');if(imageSubmit)imageSubmit.addEventListener('click',()=>submitAnswer({answers:Array.from(selected).sort((a,b)=>a-b)}));</script></body></html>`;
    return new Response(page, { headers: {
        "content-type": "text/html; charset=utf-8", "cache-control": "no-store, max-age=0",
        "x-content-type-options": "nosniff", "referrer-policy": "no-referrer",
        "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self' stun: base-uri 'none'; frame-ancestors 'none'"
    }});
}

function formatNetworkCheckReport(report) {
    if (!report) return ["", "🌐 网络检测：未收到浏览器检测结果"];
    const w = report.webrtc || {};
    const lines = ["", "🌐 <b>浏览器网络检测（辅助信息）</b>"];
    lines.push("WebRTC: " + (w.supported ? "支持" : "不支持/不可用") + "；ICE 收集：" + (w.completed ? "完成" : "未完成"));
    lines.push("WebRTC 公网候选 IP: " + (w.publicIps?.length ? w.publicIps.map(htmlEscape).join(", ") : "未发现"));
    lines.push("WebRTC 局域网候选 IP: " + (w.localIps?.length ? w.localIps.map(htmlEscape).join(", ") : "未发现（浏览器可能隐藏）"));
    lines.push("候选类型: " + (w.candidateTypes?.length ? w.candidateTypes.map(htmlEscape).join(", ") : "无"));
    return lines;
}
async function handleNetworkCheck(request, env) {
    const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
    let body; try { body = await request.json(); } catch { return new Response(JSON.stringify({ ok: false }), { status: 400, headers }); }
    const token = String(body?.token || "");
    if (!/^[a-z0-9]{32}$/.test(token)) return new Response(JSON.stringify({ ok: false }), { status: 400, headers });
    const state = await safeGetJSON(env, "webchal:" + token, null);
    if (!state || state.userId == null || await env.TOPIC_MAP.get("webused:" + token)) return new Response(JSON.stringify({ ok: false }), { status: 410, headers });
    const input = body?.report && typeof body.report === "object" ? body.report : {};
    const ips = Array.isArray(input.webrtc?.publicIps) ? input.webrtc.publicIps : [];
    const localIps = Array.isArray(input.webrtc?.localIps) ? input.webrtc.localIps : [];
    const candidates = Array.isArray(input.webrtc?.candidateTypes) ? input.webrtc.candidateTypes : [];
    const clean = { collectedAt: new Date().toISOString(), webrtc: {
        supported: Boolean(input.webrtc?.supported),
        publicIps: [...new Set(ips.filter(v => typeof v === "string").map(v => v.slice(0, 64)))].slice(0, 8),
        localIps: [...new Set(localIps.filter(v => typeof v === "string").map(v => v.slice(0, 64)))].slice(0, 8),
        candidateTypes: [...new Set(candidates.filter(v => ["host", "srflx", "relay", "prflx"].includes(v)))].slice(0, 4),
        completed: Boolean(input.webrtc?.completed)
    } };
    await env.TOPIC_MAP.put("netcheck:" + token, JSON.stringify(clean), { expirationTtl: 600 });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
}

async function handleWebVerification(request, env, ctx) {
    const headers = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" };
    let body;
    try { body = await request.json(); } catch {
        return new Response(JSON.stringify({ ok: false, error: "请求格式错误" }), { status: 400, headers });
    }
    const token = String(body?.token || "");
    const answer = body?.answer;
    const answers = body?.answers;
    if (!/^[a-z0-9]{32}$/.test(token) || (!(typeof answer === "number" && Number.isInteger(answer)) && !(Array.isArray(answers) && answers.every(x => Number.isInteger(x))))) {
        return new Response(JSON.stringify({ ok: false, error: "验证请求无效" }), { status: 400, headers });
    }
    if (await env.TOPIC_MAP.get(`webused:${token}`)) {
        return new Response(JSON.stringify({ ok: false, error: "此验证已使用，请返回 Telegram 重新开始" }), { status: 409, headers });
    }
    const state = await safeGetJSON(env, `webchal:${token}`, null);
    if (!state || !Array.isArray(state.options) || state.userId == null) {
        return new Response(JSON.stringify({ ok: false, error: "验证已过期，请返回 Telegram 重新发送消息" }), { status: 410, headers });
    }
    let isCorrect = false;
    if (state.verifyMode === "image") {
        if (!Array.isArray(answers) || answers.some(x => x < 0 || x >= state.options.length) || new Set(answers).size !== answers.length) {
            return new Response(JSON.stringify({ ok: false, error: "图片选择无效" }), { status: 400, headers });
        }
        const submitted = [...answers].sort((a,b)=>a-b);
        const expected = [...(state.answerIndexes || [])].sort((a,b)=>a-b);
        isCorrect = submitted.length === expected.length && submitted.every((v,i)=>v===expected[i]);
    } else {
        if (answer < 0 || answer >= state.options.length) return new Response(JSON.stringify({ok:false,error:"选项无效"}),{status:400,headers});
        isCorrect = answer === state.answerIndex;
    }
    if (!isCorrect) {
        state.attempts = (state.attempts || 0) + 1;
        if (state.attempts >= 3) {
            await env.TOPIC_MAP.delete(`webchal:${token}`);
            await env.TOPIC_MAP.delete(`user_challenge:${state.userId}`);
            return new Response(JSON.stringify({ ok: false, error: "答错次数过多，请回到 Telegram 重新发起验证" }), { status: 403, headers });
        }
        await env.TOPIC_MAP.put(`webchal:${token}`, JSON.stringify(state), { expirationTtl: CONFIG.VERIFY_EXPIRE_SECONDS });
        return new Response(JSON.stringify({ ok: false, error: `答案不正确，还可尝试 ${3 - state.attempts} 次` }), { status: 403, headers });
    }

    await env.TOPIC_MAP.put(`webused:${token}`, "1", { expirationTtl: 600 });
    const cf = request.cf || {};
    const audit = {
        ip: request.headers.get("CF-Connecting-IP") || "不可用",
        country: cf.country || "未知", region: cf.region || "未知", city: cf.city || "未知",
        timezone: cf.timezone || "未知", asn: cf.asn || "未知", asOrganization: cf.asOrganization || "未知",
        colo: cf.colo || "未知", userAgent: request.headers.get("User-Agent") || "不可用",
        language: request.headers.get("Accept-Language") || "不可用", verifiedAt: new Date().toISOString()
    };
    const networkCheck = await safeGetJSON(env, "netcheck:" + token, null);
    audit.webrtc = networkCheck && networkCheck.webrtc ? networkCheck.webrtc : null;
    audit.telegramUsername = state.telegramUser && state.telegramUser.username ? state.telegramUser.username : "";
    const userId = state.userId;
    const pendingIds = Array.isArray(state.pending_ids)
        ? state.pending_ids.slice(-CONFIG.PENDING_MAX_MESSAGES)
        : [];

    // 必须先持久化待回放消息，再删除挑战数据，避免后续 Telegram API 异常造成消息线索丢失。
    if (pendingIds.length > 0) {
        const pendingKey = `pending:${userId}`;
        const previous = await safeGetJSON(env, pendingKey, null);
        const mergedIds = [...new Set([
            ...(Array.isArray(previous?.ids) ? previous.ids : []),
            ...pendingIds
        ])].slice(-CONFIG.PENDING_MAX_MESSAGES);
        await env.TOPIC_MAP.put(pendingKey, JSON.stringify({
            ids: mergedIds,
            telegramUser: state.telegramUser || previous?.telegramUser || null
        }), { expirationTtl: 86400 });
    }

    await userSessionCall(env,userId,{action:"complete"});
    await env.TOPIC_MAP.put(`verified:${userId}`, "1", { expirationTtl: CONFIG.VERIFIED_EXPIRE_SECONDS });
    rememberVerified(userId,"1");
    await env.TOPIC_MAP.put(`last_activity:${userId}`, String(Date.now()), { expirationTtl: CONFIG.VERIFIED_EXPIRE_SECONDS });
    await env.TOPIC_MAP.delete(`needs_verify:${userId}`);
    await env.TOPIC_MAP.delete(`webchal:${token}`);
    await env.TOPIC_MAP.delete(`user_challenge:${userId}`);
    await env.TOPIC_MAP.put(`verify_audit:${userId}`, JSON.stringify(audit), { expirationTtl: CONFIG.VERIFIED_EXPIRE_SECONDS });

    const tg = state.telegramUser || {};
    const tgName = [tg.first_name, tg.last_name].filter(Boolean).join(" ") || "未知";
    const report = [
        "🛡️ <b>网页验证通过</b>",
        "Telegram UID: <code>" + htmlEscape(userId) + "</code>",
        "昵称: " + htmlEscape(tgName),
        "用户名: " + (tg.username ? "@" + htmlEscape(tg.username) : "无"),
        "验证状态: ✅ 已验证",
        "封禁状态: " + ((await env.TOPIC_MAP.get("banned:" + userId)) ? "🚫 已封禁" : "✅ 正常"),
        "IP: <code>" + htmlEscape(audit.ip) + "</code>",
        "地区: " + [audit.country,audit.region,audit.city].map(htmlEscape).join(" / "),
        "网络: ASN " + htmlEscape(audit.asn) + " · " + htmlEscape(audit.asOrganization),
        "时区: " + htmlEscape(audit.timezone) + " · Cloudflare 节点: " + htmlEscape(audit.colo),
        "语言: " + htmlEscape(audit.language),
        "浏览器/设备: <code>" + htmlEscape(audit.userAgent) + "</code>",
        "时间: " + htmlEscape(audit.verifiedAt),
        ...formatNetworkCheckReport(networkCheck)
    ].join("\n");
    let topicRec = await safeGetJSON(env, "user:" + userId, null);
    if (!topicRec || !topicRec.thread_id) topicRec = await getOrCreateUserTopicRec(tg, "user:" + userId, env, userId);
    const topicId = Number(topicRec.thread_id);
    const bannedNow = Boolean(await env.TOPIC_MAP.get("banned:" + userId));
    const cardButtons = [
        [{text:"🚫 封禁用户",callback_data:"usr:ban:" + userId},{text:"✅ 解除封禁",callback_data:"usr:unban:" + userId}],
        [{text:"🌟 永久信任",callback_data:"usr:trust:" + userId},{text:"🔄 重置验证",callback_data:"usr:reset:" + userId}],
        [{text:"🔄 刷新用户信息",callback_data:"usr:refresh:" + userId}]
    ];
    if (bannedNow) cardButtons[0] = [{text:"✅ 解除封禁",callback_data:"usr:unban:" + userId},{text:"🔄 重置验证",callback_data:"usr:reset:" + userId}];
    const cardResult = await tgCall(env, "sendMessage", {chat_id:env.SUPERGROUP_ID,message_thread_id:topicId,text:report,parse_mode:"HTML",disable_web_page_preview:true,reply_markup:{inline_keyboard:cardButtons}});
    if (!cardResult.ok) Logger.error("verification_user_card_failed", new Error(cardResult.description || "Telegram API error"), {userId:userId,topicId:topicId});
    else await env.TOPIC_MAP.put("user_card:" + userId, String(cardResult.result.message_id));
    await tgCall(env, "sendMessage", { chat_id: userId, text: "✅ 网页验证成功！你现在可以正常发送消息了。" });

    // Drain messages captured by the per-user Durable Object gate. New messages
    // arriving during replay are queued until the queue is atomically empty.
    let queuedIds = [];
    let replay = { forwarded: 0, failed: 0 };
    for (let batch = 0; batch < 5; batch++) {
        const taken = await userSessionCall(env,userId,{action:"take"});
        queuedIds = [...new Set([...(queuedIds || []), ...(taken.ids || [])])];
        if (taken.done) break;
        const pendingKey = `pending:${userId}`;
        const previous = await safeGetJSON(env,pendingKey,null);
        const merged = [...new Set([...(Array.isArray(previous?.ids)?previous.ids:[]), ...queuedIds])].slice(-CONFIG.PENDING_MAX_MESSAGES);
        await env.TOPIC_MAP.put(pendingKey,JSON.stringify({ids:merged,telegramUser:state.telegramUser||null}),{expirationTtl:86400});
        const batchReplay = await replayPendingMessages(userId,state.telegramUser,env,ctx);
        replay.forwarded += batchReplay.forwarded;
        replay.failed += batchReplay.failed;
        queuedIds = [];
    }
    if (replay.forwarded) {
        await tgCall(env, "sendMessage", {
            chat_id: userId,
            text: `📩 验证期间的 ${replay.forwarded} 条消息已转发到管理员话题。`
        });
    }
    if (replay.failed) {
        await tgCall(env, "sendMessage", {
            chat_id: userId,
            text: `⚠️ 有 ${replay.failed} 条消息暂时未送达，系统已保留并会在你下次发消息时自动重试，无需重新发送。`
        });
    }
    Logger.info("web_verification_passed", { userId, ip: audit.ip, country: audit.country, city: audit.city, asn: audit.asn });
    return new Response(JSON.stringify({ ok: true }), { headers });
}

async function handleCallbackQuery(query, env, ctx) {
    try {
        const data = query.data || "";

        // 用户话题顶部信息卡操作：管理员身份与话题归属双重校验
        if (data.startsWith("usr:")) {
            const adminId = query.from && query.from.id;
            const chat = query.message && query.message.chat;
            const threadId = query.message && query.message.message_thread_id;
            if (!adminId || String(chat && chat.id) !== String(env.SUPERGROUP_ID) || !(await isAdminUser(env, adminId))) {
                await tgCall(env,"answerCallbackQuery",{callback_query_id:query.id,text:"⛔ 无权操作",show_alert:true});
                return;
            }
            const parts = data.split(":");
            const action = parts[1];
            const targetId = Number(parts[2]);
            if (!Number.isSafeInteger(targetId) || ["ban","unban","trust","reset","refresh"].indexOf(action) < 0) {
                await tgCall(env,"answerCallbackQuery",{callback_query_id:query.id,text:"⛔ 操作数据无效，请刷新用户信息卡",show_alert:true});
                return;
            }

            // 先检查 thread->user 反向映射；旧数据缺失时，以 user 记录中的 thread_id 校验并修复映射。
            let mappedUser = threadId ? await env.TOPIC_MAP.get("thread:" + threadId) : null;
            if (Number(mappedUser) !== targetId && threadId) {
                const userRec = await safeGetJSON(env,"user:" + targetId,null);
                if (userRec && Number(userRec.thread_id) === Number(threadId)) {
                    mappedUser = String(targetId);
                    await env.TOPIC_MAP.put("thread:" + threadId,mappedUser);
                    Logger.warn("user_topic_reverse_mapping_repaired",{targetId,threadId});
                }
            }
            if (!threadId || Number(mappedUser) !== targetId) {
                Logger.warn("user_topic_callback_mismatch",{
                    targetId,
                    threadId:threadId || null,
                    mappedUser:mappedUser || null,
                    callbackData:data
                });
                await tgCall(env,"answerCallbackQuery",{callback_query_id:query.id,text:"⛔ 用户话题映射异常，请刷新用户信息卡",show_alert:true});
                return;
            }
            if (action === "ban") await env.TOPIC_MAP.put("banned:" + targetId,"1");
            if (action === "unban") await env.TOPIC_MAP.delete("banned:" + targetId);
            if (action === "trust") { const session=await userSessionCall(env,targetId,{action:"trust"}); if(!session.ok||!session.trusted) throw new Error("Durable Object trust update failed"); await env.TOPIC_MAP.put("verified:" + targetId,"trusted"); await env.TOPIC_MAP.delete("needs_verify:" + targetId); await env.TOPIC_MAP.delete("last_activity:" + targetId); rememberVerified(targetId,"trusted"); }
            if (action === "reset") { const session=await userSessionCall(env,targetId,{action:"reset"}); if(!session.ok) throw new Error("Durable Object reset failed"); forgetVerified(targetId); await env.TOPIC_MAP.delete("verified:" + targetId); await env.TOPIC_MAP.delete("last_activity:" + targetId); await env.TOPIC_MAP.delete("needs_verify:" + targetId); }
            await writeAdminLog(env,"user_card_action",{adminId:adminId,userId:targetId,action:action});
            const statusText = action === "ban" ? "🚫 用户已封禁" : action === "unban" ? "✅ 已解除封禁" : action === "trust" ? "🌟 已设为永久信任" : action === "reset" ? "🔄 已重置验证" : "🔄 已刷新用户信息";
            await tgCall(env,"answerCallbackQuery",{callback_query_id:query.id,text:statusText,show_alert:true});
            const rec = await safeGetJSON(env,"user:" + targetId,null);
            const audit = await safeGetJSON(env,"verify_audit:" + targetId,null);
            const banned = Boolean(await env.TOPIC_MAP.get("banned:" + targetId));
            const sessionStatus = await userSessionCall(env,targetId,{action:"status"});
            const verified = sessionStatus.trusted ? "trusted" : sessionStatus.verified ? "1" : null;
            const userTitle = rec && rec.title ? rec.title : "未知用户";
            const infoLines = ["🛡️ <b>用户信息与安全状态</b>","Telegram UID: <code>" + targetId + "</code>","昵称/话题: " + htmlEscape(userTitle),"用户名: " + (audit && audit.telegramUsername ? "@" + htmlEscape(audit.telegramUsername) : "无"),"验证状态: " + (verified === "trusted" ? "🌟 永久信任" : verified ? "✅ 已验证" : "❌ 未验证"),"封禁状态: " + (banned ? "🚫 已封禁" : "✅ 正常"),"IP: <code>" + htmlEscape(audit && audit.ip || "未知") + "</code>","地区: " + htmlEscape(audit ? [audit.country,audit.region,audit.city].filter(Boolean).join(" / ") : "未知"),"网络: ASN " + htmlEscape(audit && audit.asn || "未知") + " · " + htmlEscape(audit && audit.asOrganization || "未知"),"时区: " + htmlEscape(audit && audit.timezone || "未知") + " · Cloudflare 节点: " + htmlEscape(audit && audit.colo || "未知"),"语言: " + htmlEscape(audit && audit.language || "未知"),"浏览器/设备: <code>" + htmlEscape(audit && audit.userAgent || "未知") + "</code>","验证时间: " + htmlEscape(audit && audit.verifiedAt || "未知"),
                "语言: " + htmlEscape(audit && audit.language || "未知"),"WebRTC: " + (audit && audit.webrtc ? (audit.webrtc.supported ? "支持" : "不支持/不可用") + "；ICE 收集：" + (audit.webrtc.completed ? "完成" : "未完成") : "未收到检测结果"),"WebRTC 公网候选 IP: " + htmlEscape(audit && audit.webrtc && audit.webrtc.publicIps && audit.webrtc.publicIps.length ? audit.webrtc.publicIps.join(", ") : "未发现"),"WebRTC 局域网候选 IP: " + htmlEscape(audit && audit.webrtc && audit.webrtc.localIps && audit.webrtc.localIps.length ? audit.webrtc.localIps.join(", ") : "未发现")];
            const infoText = infoLines.join("\n");
            const buttons = [[{text:banned ? "✅ 解除封禁" : "🚫 封禁用户",callback_data:"usr:" + (banned ? "unban" : "ban") + ":" + targetId},{text:"🔄 重置验证",callback_data:"usr:reset:" + targetId}],[{text:"🌟 永久信任",callback_data:"usr:trust:" + targetId},{text:"🔄 刷新信息",callback_data:"usr:refresh:" + targetId}]];
            await tgCall(env,"editMessageText",{chat_id:chat.id,message_id:query.message.message_id,text:infoText,parse_mode:"HTML",reply_markup:{inline_keyboard:buttons}});
            return;
        }

        // 私聊管理员可视化菜单回调：每次点击都重新校验管理员身份
        if (data.startsWith("adm:")) {
            const adminId = query.from?.id;
            const privateChat = query.message?.chat?.type === "private";
            if (!adminId || !privateChat || !(await isAdminUser(env, adminId))) {
                await tgCall(env, "answerCallbackQuery", {
                    callback_query_id: query.id,
                    text: "⛔ 无权使用此管理菜单",
                    show_alert: true
                });
                return;
            }

            // 立即确认点击，避免 Telegram 按钮一直转圈；后续操作结果通过提示消息/菜单反馈。
            await tgCall(env,"answerCallbackQuery",{callback_query_id:query.id});
            const action=data.slice(4);
            if(action==="settings"){
                const shown = await showAdminSettings(query.message.chat.id,env,query.message.message_id);
                if (!shown?.ok) {
                    Logger.error("admin_settings_menu_display_failed", shown?.description || "unknown", {
                        adminId, messageId: query.message.message_id
                    });
                    await tgCall(env,"sendMessage",{
                        chat_id: query.message.chat.id,
                        text:"⚠️ 验证与过滤菜单暂时无法显示，请稍后重试。系统已记录错误。"
                    });
                }
                return;
            }
            if(action==="verify_mode:simple"||action==="verify_mode:complex"){
                const mode=action==="verify_mode:simple"?"simple":"complex";
                const current=await getAdminSettings(env);
                const next={...current,verifyMode:mode};
                const saved=await saveAdminSettings(env,next);
                await writeAdminLog(env,"verification_mode_changed",{adminId,mode,previous:current.verifyMode});
                const refreshed=await showAdminSettings(query.message.chat.id,env,query.message.message_id,saved);
                if(!refreshed?.ok && refreshed?.description!=="Bad Request: message is not modified"){
                    Logger.error("verification_menu_refresh_failed",refreshed?.description||"unknown",{adminId,mode,messageId:query.message.message_id});
                    await tgCall(env,"sendMessage",{chat_id:query.message.chat.id,text:"验证模式已保存为："+(mode==="simple"?"简单":"复杂")+"。请重新打开设置菜单查看。"});
                }
                return;
            }
            if(action==="keywords"){await showKeywordMenu(query.message.chat.id,env);return;}
            if(action==="stats"){await showAdminStats(query.message.chat.id,env);return;}
            if(action==="export"){try{await exportAdminUsers(query.message.chat.id,env);}catch(e){await tgCall(env,"sendMessage",{chat_id:query.message.chat.id,text:"导出失败："+e.message});}return;}
            if(action==="logs"){const p=await env.TOPIC_MAP.list({prefix:"adminlog:",limit:20}),a=[];for(const x of p.keys.reverse()){const l=await safeGetJSON(env,x.name,null);if(l)a.push((l.at||"")+" | "+(l.action||"")+" | UID "+(l.userId||"-"));}await tgCall(env,"sendMessage",{chat_id:query.message.chat.id,text:"📜 管理员日志\n\n最近 "+a.length+" 条记录：\n"+(a.join("\n")||"暂无日志"),reply_markup:{inline_keyboard:[[{text:"🔄 刷新日志",callback_data:"adm:logs"}],[{text:"📊 返回运行统计",callback_data:"adm:stats"},{text:"🏠 主菜单",callback_data:"adm:menu"}]]}});return;}
            if(action.startsWith("linkmode:")){const mode=action.split(":")[1];if(!["off","all","blacklist","whitelist"].includes(mode)){await tgCall(env,"answerCallbackQuery",{callback_query_id:query.id,text:"无效的链接过滤模式",show_alert:true});return;}const settings=await getAdminSettings(env);const previous=settings.linkMode;settings.linkMode=mode;const saved=await saveAdminSettings(env,settings);await writeAdminLog(env,"link_filter_mode_changed",{adminId,mode,previous});await showAdminSettings(query.message.chat.id,env,query.message.message_id,saved);return;}
            if(action==="keyword_toggle"||action==="action_toggle"){const settings=await getAdminSettings(env);if(action==="keyword_toggle")settings.keywordEnabled=!settings.keywordEnabled;else settings.violationAction=settings.violationAction==="notify"?"delete":"notify";const saved=await saveAdminSettings(env,settings);await writeAdminLog(env,action,{adminId,settings:saved});await showAdminSettings(query.message.chat.id,env,query.message.message_id,saved);return;}
            if(action==="keyword_add"||action==="keyword_remove"){await env.TOPIC_MAP.put("admin_action:"+adminId,action,{expirationTtl:300});await tgCall(env,"sendMessage",{chat_id:query.message.chat.id,text:action==="keyword_add"?"请发送要添加的关键词。":"请发送要删除的关键词。"});return;}
            if(action==="domain_add"||action==="domain_remove"){await env.TOPIC_MAP.put("admin_action:"+adminId,action,{expirationTtl:300});await tgCall(env,"sendMessage",{chat_id:query.message.chat.id,text:"请发送域名，例如 example.com（不要带协议）。"});return;}
            if (action === "menu") {
                await sendPrivateAdminHelp(query.message.chat.id, env);
                return;
            }
            if (action === "cleanup") {
                await tgCall(env, "sendMessage", {
                    chat_id: query.message.chat.id,
                    text: "🧹 已启动全局清理，清理报告会发送到管理群。"
                });
                ctx.waitUntil(handleCleanupCommand(undefined, env));
                return;
            }

            const allowedActions = new Set(["info", "verifyreset", "trust", "ban", "unban"]);
            if (!allowedActions.has(action)) {
                await tgCall(env,"sendMessage",{chat_id:query.message.chat.id,text:"⚠️ 未识别的设置操作："+action});
                Logger.warn("unknown_admin_callback_action",{adminId,action});
                return;
            }
            await env.TOPIC_MAP.put(`admin_action:${adminId}`, action, { expirationTtl: 300 });
            const prompts = {
                info: "👤 请发送要查询的用户 Telegram UID。",
                verifyreset: "🔄 请发送要重置验证的用户 Telegram UID。",
                trust: "🌟 请发送要设为永久信任的用户 Telegram UID。",
                ban: "🚫 请发送要封禁的用户 Telegram UID。",
                unban: "✅ 请发送要解除封禁的用户 Telegram UID。"
            };
            await tgCall(env, "sendMessage", {
                chat_id: query.message.chat.id,
                text: prompts[action] + "\n\n操作将在 5 分钟后自动取消。"
            });
            return;
        }

        if (!data.startsWith("verify:")) return;

        const parts = data.split(":");
        if (parts.length !== 3) return;

        const verifyId = parts[1];
        const selectedIndex = parseInt(parts[2]);  // 【修复 #6】用户选择的索引
        const userId = query.from.id;

        const stateStr = await env.TOPIC_MAP.get(`chal:${verifyId}`);
        if (!stateStr) {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "❌ 验证已过期，请重发消息",
                show_alert: true
            });
            return;
        }

        let state;
        try {
            state = JSON.parse(stateStr);
        } catch(e) {
             await tgCall(env, "answerCallbackQuery", {
                 callback_query_id: query.id,
                 text: "❌ 数据错误",
                 show_alert: true
             });
             return;
        }

        // 【修复 #1】验证用户ID匹配
        if (state.userId && state.userId !== userId) {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "❌ 无效的验证",
                show_alert: true
            });
            return;
        }

        // 【修复 #6】验证索引有效性
        if (isNaN(selectedIndex) || selectedIndex < 0 || selectedIndex >= state.options.length) {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "❌ 无效选项",
                show_alert: true
            });
            return;
        }

        if (selectedIndex === state.answerIndex) {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "✅ 验证通过"
            });

            Logger.info('verification_passed', {
                userId,
                verifyId,
                selectedOption: state.options[selectedIndex]
            });

            // 30天有效期 - 使用配置常量
            await env.TOPIC_MAP.put(`verified:${userId}`, "1", { expirationTtl: CONFIG.VERIFIED_EXPIRE_SECONDS });
            rememberVerified(userId,"1");
            await env.TOPIC_MAP.put(`last_activity:${userId}`, String(Date.now()), { expirationTtl: CONFIG.VERIFIED_EXPIRE_SECONDS });
            await env.TOPIC_MAP.delete(`needs_verify:${userId}`);

            // 【修复 #1】清理所有相关挑战
            await env.TOPIC_MAP.delete(`chal:${verifyId}`);
            await env.TOPIC_MAP.delete(`user_challenge:${userId}`);

            await tgCall(env, "editMessageText", {
                chat_id: userId,
                message_id: query.message.message_id,
                text: "✅ **验证成功**\n\n您现在可以自由对话了。",
                parse_mode: "Markdown"
            });

            const hasPending = (Array.isArray(state.pending_ids) && state.pending_ids.length > 0) || !!state.pending;
            if (hasPending) {
                try {
                    let pendingIds = [];
                    if (Array.isArray(state.pending_ids)) {
                        pendingIds = state.pending_ids.slice();
                    } else if (state.pending) {
                        pendingIds = [state.pending];
                    }

                    // 限制一次性转发量，避免用户恶意堆积导致执行超时
                    if (pendingIds.length > CONFIG.PENDING_MAX_MESSAGES) {
                        pendingIds = pendingIds.slice(pendingIds.length - CONFIG.PENDING_MAX_MESSAGES);
                    }

                    let forwardedCount = 0;
                    for (const pendingId of pendingIds) {
                        if (!pendingId) continue;
                        const forwardedKey = `forwarded:${userId}:${pendingId}`;
                        const alreadyForwarded = await env.TOPIC_MAP.get(forwardedKey);
                        if (alreadyForwarded) {
                            Logger.info('message_forward_duplicate_skipped', { userId, messageId: pendingId });
                            continue;
                        }

                        const fakeMsg = {
                            message_id: pendingId,
                            chat: { id: userId, type: "private" },
                            from: query.from,
                        };

                        await forwardToTopic(fakeMsg, userId, `user:${userId}`, env, ctx);
                        await env.TOPIC_MAP.put(forwardedKey, "1", { expirationTtl: 3600 });
                        forwardedCount++;
                    }

                    if (forwardedCount > 0) {
                        await tgCall(env, "sendMessage", {
                            chat_id: userId,
                            text: `📩 刚才的 ${forwardedCount} 条消息已帮您送达。`
                        });
                    }
                } catch (e) {
                    Logger.error('pending_message_forward_failed', e, { userId });
                    await tgCall(env, "sendMessage", {
                        chat_id: userId,
                        text: "⚠️ 自动发送失败，请重新发送您的消息。"
                    });
                }
            }
        } else {
            Logger.info('verification_failed', {
                userId,
                verifyId,
                selectedIndex,
                correctIndex: state.answerIndex
            });

            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "❌ 答案错误",
                show_alert: true
            });
        }
    } catch (e) {
        Logger.error('callback_query_error', e, {
            userId: query.from?.id,
            callbackData: query.data
        });
        // 管理菜单入口已提前 answerCallbackQuery，不能再次用同一个 query 弹窗；
        // 出错时改为发送可见消息，避免管理员点击后表现为“完全没反应”。
        if ((query.data || "").startsWith("adm:") && query.message?.chat?.id) {
            await tgCall(env, "sendMessage", {
                chat_id: query.message.chat.id,
                text: "⚠️ 管理操作执行失败，请稍后重试。错误已记录到 Worker 日志。"
            });
        } else {
            await tgCall(env, "answerCallbackQuery", {
                callback_query_id: query.id,
                text: "⚠️ 系统错误，请重试",
                show_alert: true
            });
        }
    }
}

// ---------------- 辅助函数 ----------------

/**
 * 【修复 #8】批量清理命令处理函数（优化并发性能）
 *
 * 功能说明：
 * 1. 检查所有用户的话题记录
 * 2. 找出话题ID已不存在（被删除）的用户
 * 3. 删除这些用户的KV存储记录和验证状态
 * 4. 让他们下次发消息时重新验证并创建新话题
 *
 * 使用场景：
 * - 管理员手动删除了多个用户话题后
 * - 需要批量重置这些用户的状态
 *
 * @param {number} threadId - 当前话题ID（通常在General话题中调用）
 * @param {object} env - 环境变量对象
 */
async function handleCleanupCommand(threadId, env) {
    const lockKey = "cleanup:lock";
    const locked = await env.TOPIC_MAP.get(lockKey);
    if (locked) {
        await tgCall(env, "sendMessage", withMessageThreadId({
            chat_id: env.SUPERGROUP_ID,
            text: "⏳ **已有清理任务正在运行，请稍后再试。**",
            parse_mode: "Markdown"
        }, threadId));
        return;
    }

    await env.TOPIC_MAP.put(lockKey, "1", { expirationTtl: CONFIG.CLEANUP_LOCK_TTL_SECONDS });

    // 发送处理中的消息
    await tgCall(env, "sendMessage", withMessageThreadId({
        chat_id: env.SUPERGROUP_ID,
        text: "🔄 **正在扫描需要清理的用户...**",
        parse_mode: "Markdown"
    }, threadId));

    let cleanedCount = 0;
    let errorCount = 0;
    const cleanedUsers = [];
    let scannedCount = 0;

    try {
        // 逐页扫描，避免一次性拉取全部 keys 导致超时/内存膨胀
        let cursor = undefined;
        do {
            const result = await env.TOPIC_MAP.list({ prefix: "user:", cursor });
            const names = (result.keys || []).map(k => k.name);
            scannedCount += names.length;

            // 批量并发处理（限制并发数）
            for (let i = 0; i < names.length; i += CONFIG.CLEANUP_BATCH_SIZE) {
                const batch = names.slice(i, i + CONFIG.CLEANUP_BATCH_SIZE);

                const results = await Promise.allSettled(
                    batch.map(async (name) => {
                        const rec = await safeGetJSON(env, name, null);
                    if (!rec || !rec.thread_id) return null;

                    const userId = name.slice(5);
                    const topicThreadId = rec.thread_id;

                    // 检测话题是否存在：尝试向话题发送测试消息
                    const probe = await probeForumThread(env, topicThreadId, {
                        userId,
                        reason: "cleanup_check",
                        doubleCheckOnMissingThreadId: false
                    });

                    // cleanup 要求更保守：仅在明确缺失/重定向时清理，避免误删有效记录
                    if (probe.status === "redirected" || probe.status === "missing") {
                            await env.TOPIC_MAP.delete(name);
                            await env.TOPIC_MAP.delete(`verified:${userId}`);
                            await env.TOPIC_MAP.delete(`thread:${topicThreadId}`);

                            return {
                                userId,
                                threadId: topicThreadId,
                                title: rec.title || "未知"
                            };
                    } else if (probe.status === "probe_invalid") {
                        Logger.warn('cleanup_probe_invalid_message', {
                            userId,
                            threadId: topicThreadId,
                            errorDescription: probe.description
                        });
                    } else if (probe.status === "unknown_error") {
                        Logger.warn('cleanup_probe_failed_unknown', {
                            userId,
                            threadId: topicThreadId,
                            errorDescription: probe.description
                        });
                    } else if (probe.status === "missing_thread_id") {
                        Logger.warn('cleanup_probe_missing_thread_id', { userId, threadId: topicThreadId });
                    }

                    return null;
                })
            );

            // 处理结果
            results.forEach(result => {
                if (result.status === 'fulfilled' && result.value) {
                    cleanedCount++;
                    cleanedUsers.push(result.value);
                    Logger.info('cleanup_user', {
                        userId: result.value.userId,
                        threadId: result.value.threadId
                    });
                } else if (result.status === 'rejected') {
                    errorCount++;
                    Logger.error('cleanup_batch_error', result.reason);
                }
            });

                // 防止速率限制
                if (i + CONFIG.CLEANUP_BATCH_SIZE < names.length) {
                    await new Promise(r => setTimeout(r, 600));
                }
            }

            cursor = result.list_complete ? undefined : result.cursor;

            // 在分页之间让出时间片，降低单次执行压力
            if (cursor) {
                await new Promise(r => setTimeout(r, 200));
            }
        } while (cursor);

        // 生成并发送清理报告
        let reportText = `✅ **清理完成**\n\n`;
        reportText += `📊 **统计信息**\n`;
        reportText += `- 扫描用户数: ${scannedCount}\n`;
        reportText += `- 已清理用户数: ${cleanedCount}\n`;
        reportText += `- 错误数: ${errorCount}\n\n`;

        if (cleanedCount > 0) {
            reportText += `🗑️ **已清理的用户** (话题已删除):\n`;
            for (const user of cleanedUsers.slice(0, CONFIG.MAX_CLEANUP_DISPLAY)) {
                reportText += `- UID: \`${user.userId}\` | 话题: ${user.title}\n`;
            }
            if (cleanedUsers.length > CONFIG.MAX_CLEANUP_DISPLAY) {
                reportText += `\n...(还有 ${cleanedUsers.length - CONFIG.MAX_CLEANUP_DISPLAY} 个用户)\n`;
            }
            reportText += `\n💡 这些用户下次发消息时将重新进行人机验证并创建新话题。`;
        } else {
            reportText += `✨ 没有发现需要清理的用户记录。`;
        }

        Logger.info('cleanup_completed', {
            cleanedCount,
            errorCount,
            totalUsers: scannedCount
        });

        await tgCall(env, "sendMessage", withMessageThreadId({
            chat_id: env.SUPERGROUP_ID,
            text: reportText,
            parse_mode: "Markdown"
        }, threadId));

    } catch (e) {
        Logger.error('cleanup_failed', e, { threadId });
        await tgCall(env, "sendMessage", withMessageThreadId({
            chat_id: env.SUPERGROUP_ID,
            text: `❌ **清理过程出错**\n\n错误信息: \`${e.message}\``,
            parse_mode: "Markdown"
        }, threadId));
    } finally {
        await env.TOPIC_MAP.delete(lockKey);
    }
}

// ---------------- 其他辅助函数 ----------------

// 为话题建立 thread->user 映射，避免管理员命令时全量 KV 反查
async function createTopic(from, key, env, userId) {
    const title = buildTopicTitle(from);
    if (!env.SUPERGROUP_ID.toString().startsWith("-100")) throw new Error("SUPERGROUP_ID必须以-100开头");
    const res = await tgCall(env, "createForumTopic", { chat_id: env.SUPERGROUP_ID, name: title });
    if (!res.ok) throw new Error(`创建话题失败: ${res.description}`);
    const rec = { thread_id: res.result.message_thread_id, title, closed: false };
    await env.TOPIC_MAP.put(key, JSON.stringify(rec));
    if (userId) {
        await env.TOPIC_MAP.put(`thread:${rec.thread_id}`, String(userId));
    }
    return rec;
}

// 【修复 #2】更新话题状态 - 修复异步操作未等待
async function updateThreadStatus(threadId, isClosed, env) {
    try {
        const mappedUser = await env.TOPIC_MAP.get(`thread:${threadId}`);
        if (mappedUser) {
            const userKey = `user:${mappedUser}`;
            const rec = await safeGetJSON(env, userKey, null);
            if (rec && Number(rec.thread_id) === Number(threadId)) {
                rec.closed = isClosed;
                await env.TOPIC_MAP.put(userKey, JSON.stringify(rec));
                Logger.info('thread_status_updated', { threadId, isClosed, updatedCount: 1 });
                return;
            }

            // 映射失效：清理后降级全量扫描
            await env.TOPIC_MAP.delete(`thread:${threadId}`);
        }

        const allKeys = await getAllKeys(env, "user:");
        const updates = [];

        for (const { name } of allKeys) {
            const rec = await safeGetJSON(env, name, null);
            if (rec && Number(rec.thread_id) === Number(threadId)) {
                rec.closed = isClosed;
                updates.push(env.TOPIC_MAP.put(name, JSON.stringify(rec)));
            }
        }

        await Promise.all(updates);
        Logger.info('thread_status_updated', { threadId, isClosed, updatedCount: updates.length });
    } catch (e) {
        Logger.error('thread_status_update_failed', e, { threadId, isClosed });
        throw e;
    }
}

// 改进的话题标题构建（清理特殊字符）
function buildTopicTitle(from) {
  const firstName = (from.first_name || "").trim().substring(0, CONFIG.MAX_NAME_LENGTH);
  const lastName = (from.last_name || "").trim().substring(0, CONFIG.MAX_NAME_LENGTH);

  // 清理 username
  let username = "";
  if (from.username) {
      username = from.username
          .replace(/[^\w]/g, '')  // 只保留字母数字下划线
          .substring(0, 20);
  }

  // 移除控制字符和换行符
  const cleanName = (firstName + " " + lastName)
      .replace(/[\u0000-\u001F\u007F-\u009F]/g, '')
      .replace(/\s+/g, ' ')
      .trim();

  const name = cleanName || "User";
  const usernameStr = username ? ` @${username}` : "";

  // Telegram 话题标题最大长度为 128 字符
  const title = (name + usernameStr).substring(0, CONFIG.MAX_TITLE_LENGTH);

  return title;
}

// 改进的 Telegram API 调用（添加超时和 HTTPS 强制）
async function tgCall(env, method, body, timeout = CONFIG.API_TIMEOUT_MS) {
  let base = env.API_BASE || "https://api.telegram.org";

  // 【修复 #20】强制 HTTPS
  if (base.startsWith("http://")) {
      Logger.warn('api_http_upgraded', { originalBase: base });
      base = base.replace("http://", "https://");
  }

  // 验证 URL 格式
  try {
      new URL(`${base}/test`);
  } catch (e) {
      Logger.error('api_base_invalid', e, { base });
      base = "https://api.telegram.org";
  }

  // 【修复 #13】添加超时控制
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);

  try {
      const resp = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
          signal: controller.signal
      });

      clearTimeout(timeoutId);

      if (!resp.ok && resp.status >= 500) {
          Logger.warn('telegram_api_server_error', {
              method,
              status: resp.status
          });
      }

      const result = await resp.json();

      // 记录速率限制
      if (!result.ok && result.description && result.description.includes('Too Many Requests')) {
          const retryAfter = result.parameters?.retry_after || 5;
          Logger.warn('telegram_api_rate_limit', {
              method,
              retryAfter
          });
      }

      return result;
  } catch (e) {
      clearTimeout(timeoutId);

      if (e.name === 'AbortError') {
          Logger.error('telegram_api_timeout', e, { method, timeout });
          return { ok: false, description: 'Request timeout' };
      }

      Logger.error('telegram_api_failed', e, { method });
      throw e;
  }
}

async function handleMediaGroup(msg, env, ctx, { direction, targetChat, threadId }) {
    const groupId = msg.media_group_id;
    const key = `mg:${direction}:${groupId}`;
    const item = extractMedia(msg);
    if (!item) {
        await tgCall(env, "copyMessage", withMessageThreadId({
            chat_id: targetChat,
            from_chat_id: msg.chat.id,
            message_id: msg.message_id
        }, threadId));
        return;
    }
    let rec = await safeGetJSON(env, key, null);
    if (!rec) rec = { direction, targetChat, threadId: (threadId === null ? undefined : threadId), items: [], last_ts: Date.now() };
    rec.items.push({ ...item, msg_id: msg.message_id });
    rec.last_ts = Date.now();
    await env.TOPIC_MAP.put(key, JSON.stringify(rec), { expirationTtl: CONFIG.MEDIA_GROUP_EXPIRE_SECONDS });
    ctx.waitUntil(delaySend(env, key, rec.last_ts));
}

// 【修复 #15, #19】改进的媒体提取（支持更多类型，不修改原数组）
function extractMedia(msg) {
    // 图片
    if (msg.photo && msg.photo.length > 0) {
        const highestResolution = msg.photo[msg.photo.length - 1];  // 不使用 pop()
        return {
            type: "photo",
            id: highestResolution.file_id,
            cap: msg.caption || ""
        };
    }

    // 视频
    if (msg.video) {
        return {
            type: "video",
            id: msg.video.file_id,
            cap: msg.caption || ""
        };
    }

    // 文档
    if (msg.document) {
        return {
            type: "document",
            id: msg.document.file_id,
            cap: msg.caption || ""
        };
    }

    // 音频
    if (msg.audio) {
        return {
            type: "audio",
            id: msg.audio.file_id,
            cap: msg.caption || ""
        };
    }

    // 动图
    if (msg.animation) {
        return {
            type: "animation",
            id: msg.animation.file_id,
            cap: msg.caption || ""
        };
    }

    // 语音和视频消息不支持 media group
    return null;
}

// 【修复 #21】实现媒体组清理
async function flushExpiredMediaGroups(env, now) {
    try {
        const prefix = "mg:";
        const allKeys = await getAllKeys(env, prefix);
        let deletedCount = 0;

        for (const { name } of allKeys) {
            const rec = await safeGetJSON(env, name, null);
            if (rec && rec.last_ts && (now - rec.last_ts > 300000)) { // 超过 5 分钟
                await env.TOPIC_MAP.delete(name);
                deletedCount++;
            }
        }

        if (deletedCount > 0) {
            Logger.info('media_groups_cleaned', { deletedCount });
        }
    } catch (e) {
        Logger.error('media_group_cleanup_failed', e);
    }
}

// 【修复 #12, #28】改进媒体组延迟发送
async function delaySend(env, key, ts) {
    await new Promise(r => setTimeout(r, CONFIG.MEDIA_GROUP_DELAY_MS));

    const rec = await safeGetJSON(env, key, null);

    if (rec && rec.last_ts === ts) {
        // 验证媒体数组
        if (!rec.items || rec.items.length === 0) {
            Logger.warn('media_group_empty', { key });
            await env.TOPIC_MAP.delete(key);
            return;
        }

        const media = rec.items.map((it, i) => {
            if (!it.type || !it.id) {
                Logger.warn('media_group_invalid_item', { key, item: it });
                return null;
            }
            // 【修复 #28】限制 caption 长度
            const caption = i === 0 ? (it.cap || "").substring(0, 1024) : "";
            return { 
                type: it.type,
                media: it.id,
                caption
            };
        }).filter(Boolean);  // 过滤掉无效项

        if (media.length > 0) {
            try {
                const result = await tgCall(env, "sendMediaGroup", withMessageThreadId({
                    chat_id: rec.targetChat,
                    media
                }, rec.threadId));

                if (!result.ok) {
                    Logger.error('media_group_send_failed', result.description, {
                        key,
                        mediaCount: media.length
                    });
                } else {
                    Logger.info('media_group_sent', {
                        key,
                        mediaCount: media.length,
                        targetChat: rec.targetChat
                    });
                }
                if (rec.direction === "p2t") {
                    const userId = await env.TOPIC_MAP.get(`thread:${rec.threadId}`);
                    if (userId) await tgCall(env,"sendMessage",{chat_id:Number(userId),text:result.ok ? "✅ 相册消息已送达管理员。" : "⚠️ 相册消息暂未送达管理员，请稍后重试。"});
                }
            } catch (e) {
                Logger.error('media_group_send_exception', e, { key });
                if (rec.direction === "p2t") {
                    const userId = await env.TOPIC_MAP.get(`thread:${rec.threadId}`);
                    if (userId) await tgCall(env,"sendMessage",{chat_id:Number(userId),text:"⚠️ 相册消息暂未送达管理员，请稍后重试。"});
                }
            }
        }

        await env.TOPIC_MAP.delete(key);
    }
}
