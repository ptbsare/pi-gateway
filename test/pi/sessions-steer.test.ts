import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";

// PiSessionManager.chat() 的 steerIfBusy 分支：
// 微信普通消息在 Agent 运行期间用 session.steer() 注入纠偏，
// 而定时任务 / 插件命令（serial）与收尾窗口仍走原有串行锁队列。
// 全程用 fake AgentSession + stub doChat，不触碰真实 ~/.pi/agent 与网络。

type BusyKind = "steerable" | "serial";

interface FakeSession {
  isStreaming: boolean;
  steer: ReturnType<typeof vi.fn>;
}

function fakeSession(overrides: Partial<FakeSession> = {}): FakeSession {
  return { isStreaming: true, steer: vi.fn().mockResolvedValue("queued"), ...overrides };
}

function fakeRuntime() {
  return {
    getModel: () => undefined,
    getAvailable: async () => [],
    getModels: () => [],
    refresh: async () => ({}),
  } as unknown as ModelRuntime;
}

/** TS 的 private 只在编译期生效，测试里直接注入 fake 依赖 */
interface Internals {
  sessions: Map<string, unknown>;
  busy: Map<string, BusyKind>;
  locks: Map<string, Promise<void>>;
  replyContexts: Map<string, unknown>;
  doChat: (...args: unknown[]) => Promise<string>;
}

const ACK = "补充指令已加入当前任务。";

describe("PiSessionManager 任务纠偏（steerIfBusy）", () => {
  let home: string;
  let agentDir: string;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "piwx-steer-"));
    agentDir = join(home, "agent");
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(agentDir, "models.json"),
      JSON.stringify({ providers: { amax: {} } }),
      "utf8",
    );
    vi.stubEnv("PI_GATEWAY_STATE_DIR", "");
    vi.stubEnv("PI_GATEWAY_WORKSPACE", "");
    vi.stubEnv("PI_GATEWAY_MODEL", "");
    vi.stubEnv("PI_GATEWAY_ALLOW_USERS", "");
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("HOME", home);
    vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  /** 建 manager，并注入 fake session / busy 状态 / stub doChat */
  async function setup(opts: { busy?: BusyKind; session?: FakeSession | undefined } = {}) {
    const { PiSessionManager } = await import("../../src/pi/sessions.js");
    const mgr = new PiSessionManager();
    await mgr.init(fakeRuntime());
    const priv = mgr as unknown as Internals;
    const doChat = vi.fn().mockResolvedValue("串行结果");
    priv.doChat = doChat;
    const session = "session" in opts ? opts.session : fakeSession();
    if (session) priv.sessions.set("k", session);
    if (opts.busy) priv.busy.set("k", opts.busy);
    return { mgr, priv, session: session as FakeSession, doChat };
  }

  it("steerable 运行中：注入纠偏、返回确认文案、不占用串行锁", async () => {
    const { mgr, priv, session, doChat } = await setup({ busy: "steerable" });

    const reply = await mgr.chat("k", "改用 Rust 重写", { steerIfBusy: true });

    expect(reply).toBe(ACK);
    expect(session.steer).toHaveBeenCalledTimes(1);
    expect(session.steer).toHaveBeenCalledWith("改用 Rust 重写", undefined);
    expect(doChat).not.toHaveBeenCalled();
    expect(priv.locks.has("k")).toBe(false); // 未进入串行锁链
  });

  it("steer 返回 handled（输入被扩展处理器消费）：返回空串，网关按空回复跳过发送", async () => {
    const { mgr, session } = await setup({
      busy: "steerable",
      session: fakeSession({ steer: vi.fn().mockResolvedValue("handled") }),
    });

    await expect(mgr.chat("k", "随便说点什么", { steerIfBusy: true })).resolves.toBe("");
    expect(session.steer).toHaveBeenCalledTimes(1);
  });

  it("steerable 但会话已不在流式（收尾窗口）：降级走串行 doChat，不调用 steer", async () => {
    const { mgr, session, doChat } = await setup({
      busy: "steerable",
      session: fakeSession({ isStreaming: false }),
    });

    await expect(mgr.chat("k", "补充一句", { steerIfBusy: true })).resolves.toBe("串行结果");
    expect(session.steer).not.toHaveBeenCalled();
    expect(doChat).toHaveBeenCalledTimes(1);
  });

  it("serial 任务（定时任务 / 插件命令）运行中：不抢占，走串行 doChat", async () => {
    const { mgr, session, doChat } = await setup({ busy: "serial" });

    await expect(mgr.chat("k", "补充一句", { steerIfBusy: true })).resolves.toBe("串行结果");
    expect(session.steer).not.toHaveBeenCalled();
    expect(doChat).toHaveBeenCalledTimes(1);
  });

  it("未传 steerIfBusy（定时任务 pi.chat 调用）：即便 steerable 也走串行", async () => {
    const { mgr, session, doChat } = await setup({ busy: "steerable" });

    await expect(mgr.chat("k", "定时任务内容")).resolves.toBe("串行结果");
    expect(session.steer).not.toHaveBeenCalled();
    expect(doChat).toHaveBeenCalledTimes(1);
  });

  it("空闲时（无 busy 标记）：走正常串行流程", async () => {
    const { mgr, session, doChat } = await setup({});

    await expect(mgr.chat("k", "新任务", { steerIfBusy: true })).resolves.toBe("串行结果");
    expect(session.steer).not.toHaveBeenCalled();
    expect(doChat).toHaveBeenCalledTimes(1);
  });

  it("一次性指令（/skill、/mcp）随纠偏文本一并注入", async () => {
    const { mgr, session } = await setup({ busy: "steerable" });
    mgr.setDirective("k", "【skill 指令】请按 skill「foo」处理用户请求");

    await mgr.chat("k", "继续", { steerIfBusy: true });

    expect(session.steer).toHaveBeenCalledWith(
      "【skill 指令】请按 skill「foo」处理用户请求\n\n继续",
      undefined,
    );
    // 一次性：已消费
    expect(mgr.consumeDirective("k")).toBeUndefined();
  });

  it("入站图片按 ImageContent 透传给 steer", async () => {
    const { mgr, session } = await setup({ busy: "steerable" });

    await mgr.chat("k", "按这张图改", {
      steerIfBusy: true,
      images: [{ mimeType: "image/png", data: "QUJD" }],
    });

    expect(session.steer).toHaveBeenCalledWith("按这张图改", [
      { type: "image", mimeType: "image/png", data: "QUJD" },
    ]);
  });

  it("纠偏时同步刷新 replyContext，供 weixin_send 工具回发媒体", async () => {
    const { mgr, priv } = await setup({ busy: "steerable" });
    const ctx = { sendFile: vi.fn(), sendImage: vi.fn() };

    await mgr.chat("k", "补充", { steerIfBusy: true, replyContext: ctx });

    expect(priv.replyContexts.get("k")).toBe(ctx);
  });

  it("isBusy 反映 busy 状态（steerable / serial 均为 busy）", async () => {
    const { mgr, priv } = await setup({});
    expect(mgr.isBusy("k")).toBe(false);

    priv.busy.set("k", "steerable");
    expect(mgr.isBusy("k")).toBe(true);
    expect(mgr.busyCount()).toBe(1);

    priv.busy.set("k", "serial");
    expect(mgr.isBusy("k")).toBe(true);
  });
});
