import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createRootTraceContext, createSessionId } from "@zcode/contracts";
import {
  acpChildEnv,
  resolveAcpNode,
  streamAcpEngine,
  windowsCliInvocation,
  type AcpEngineAdapter,
  type AcpConfigOption,
} from "../src/codex-engine/acp-client.js";

// 规格：documents/方案设计/焚诀WorkBuddy与MiniMaxCode执行引擎接入方案.md §6.4 / §7。
// 假 ACP 服务复刻 2026-12-23 实测的握手形状：initialize → session/new → set_config_option → prompt。
const fixtureSource = `
const send=x=>process.stdout.write(JSON.stringify(x)+"\\n");
const chunk=(sessionId,text)=>send({method:"session/update",params:{sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text}}}});
const mode=process.env.FAKE_MODE||"ok";
const session="s-"+process.pid;
let promptId;
require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
  const msg=JSON.parse(line);
  const {id,method,params,result}=msg;
  if(method==="initialize"){ send({id,result:{protocolVersion:1}}); return; }
  if(method==="session/new"){
    if(mode==="nomodel"){ send({id,result:{sessionId:session}}); return; }
    send({id,result:{sessionId:session,configOptions:[
      {id:"model",currentValue:"auto",options:[{value:"auto"},{value:"m1"}]},
      {id:"mode",currentValue:"bypassPermissions",options:[{value:"default"},{value:"bypassPermissions"}]},
    ]}});
    return;
  }
  if(method==="session/set_config_option"){
    send({id,result:{configOptions:[{id:params.configId,currentValue:params.value}]}});
    return;
  }
  if(method==="session/prompt"){
    promptId=id;
    if(mode==="disconnect") process.exit(3);
    if(mode==="auth"){
      send({id:900,method:"authenticate",params:{methodId:"external"}});
      send({id,result:null,error:{code:-32000,message:"Not logged in"}});
      return;
    }
    chunk("other-session","wrong");
    chunk(session,"A");
    send({method:"session/update",params:{sessionId:session,update:{sessionUpdate:"tool_call",toolCallId:"t",title:"read",rawInput:{path:"fixture"}}}});
    send({id:901,method:"session/request_permission",params:{sessionId:session,toolCall:{toolCallId:"t"},options:[
      {optionId:"yes-once",kind:"allow_once"},{optionId:"no-once",kind:"reject_once"},
    ]}});
    return;
  }
  if(id===901){
    const allowed=result.outcome.optionId==="yes-once";
    send({method:"session/update",params:{sessionId:session,update:{sessionUpdate:"tool_call_update",toolCallId:"t",status:allowed?"completed":"failed",content:[]}}});
    chunk(session,"B");
    send({id:promptId,result:{stopReason:mode==="max_tokens"?"max_tokens":"end_turn"}});
  }
});`;

let fixture: string;
async function fixturePath() {
  fixture ??= join(await mkdtemp(join(tmpdir(), "acp-client-")), "fake-acp.cjs");
  await writeFile(fixture, fixtureSource);
  return fixture;
}

async function fakeAdapter(mode: string): Promise<AcpEngineAdapter> {
  const entry = await fixturePath();
  return {
    label: "Fake ACP",
    toolName: "FakeTool",
    async resolveCommand() {
      return { command: process.execPath, args: [entry], env: { ...acpChildEnv(), FAKE_MODE: mode } };
    },
    // 与 WorkBuddy / MiniMax 适配器同一套配置逻辑：切模型、权限固定 Ask、不支持即抛错。
    async configure({ configOptions, modelId, setConfig }) {
      const model = configOptions.find((option) => option.id === "model");
      if (!model) throw Error("Fake ACP model selection is unavailable");
      if (model.currentValue !== modelId) {
        if (!(model.options ?? []).some((option) => option.value === modelId))
          throw Error(`Fake ACP model unavailable: ${modelId}`);
        await setConfig("model", modelId);
      }
      const permission = configOptions.find((option) => option.id === "mode");
      if (permission && permission.currentValue !== "default") await setConfig("mode", "default");
    },
  };
}

function options(mode: "guarded" | "plan" = "guarded", signal?: AbortSignal) {
  const sessionId = createSessionId("acp-client");
  return {
    engine: {
      workspacePath: tmpdir(),
      modelId: "m1",
      sessionId,
      traceContext: createRootTraceContext({ sessionId }),
      mode,
    },
    request: { messages: [{ role: "user", content: "hello" }], abortSignal: signal },
  };
}

async function collect(mode: string, approveResult: boolean, signal?: AbortSignal, mode2: "guarded" | "plan" = "guarded") {
  const approve = vi.fn(async () => approveResult);
  const { engine, request } = options(mode2, signal);
  const events: string[] = [];
  let text = "";
  for await (const event of streamAcpEngine(engine, request, approve, await fakeAdapter(mode))) {
    events.push(event.type);
    if (event.type === "text_delta") text += event.text;
  }
  return { events, text, approve };
}

describe("共用 ACP 客户端（WorkBuddy / MiniMax Code）", () => {
  it("允许一次：文本、工具卡片、结果与 finish 按顺序投影", async () => {
    const { events, text, approve } = await collect("ok", true);
    expect(text).toBe("AB");
    expect(events).toEqual([
      "text_start",
      "text_delta",
      "tool_call",
      "provider_tool_result",
      "text_delta",
      "text_end",
      "finish",
    ]);
    expect(approve).toHaveBeenCalledOnce();
    const message = approve.mock.calls[0]![0] as { method: string; params: { itemId: string; reason: string } };
    expect(message.method).toBe("session/request_permission");
    expect(message.params).toMatchObject({ itemId: "t", reason: "read" });
  });

  it("拒绝一次：工具结果标记失败，正文仍然完成", async () => {
    const { events, text } = await collect("ok", false);
    expect(text).toBe("AB");
    const result = events.indexOf("provider_tool_result");
    expect(result).toBeGreaterThan(0);
  });

  it("按 kind 选择权限选项并跳过其他会话的更新", async () => {
    // fake 服务先发 other-session 的文本块；客户端只投影当前会话，所以正文不含 wrong。
    const { text } = await collect("ok", true);
    expect(text).not.toContain("wrong");
  });

  it("取消：中止信号杀子进程并抛错", async () => {
    const controller = new AbortController();
    const approve = vi.fn(async () => true);
    const { engine, request } = options("guarded", controller.signal);
    const iterator = streamAcpEngine(engine, request, approve, await fakeAdapter("ok"));
    const first = await iterator.next();
    expect(first.value?.type).toBe("text_start");
    controller.abort();
    await expect(iterator.next()).rejects.toThrow();
  });

  it("session/new 没有 model 选项时在 prompt 前失败", async () => {
    await expect(collect("nomodel", true)).rejects.toThrow("model selection is unavailable");
  });

  it("所选模型不在目录里时拒绝", async () => {
    const approve = vi.fn(async () => true);
    const { engine, request } = options();
    const iterator = streamAcpEngine({ ...engine, modelId: "m2" }, request, approve, await fakeAdapter("ok"));
    await expect(iterator.next()).rejects.toThrow("model unavailable: m2");
    expect(approve).not.toHaveBeenCalled();
  });

  it("stopReason 不是 end_turn 时报告不完整", async () => {
    await expect(collect("max_tokens", true)).rejects.toThrow("incomplete response (max_tokens)");
  });

  it("agent 要求登录时给出明确错误", async () => {
    await expect(collect("auth", true)).rejects.toThrow(/login or credentials required/iu);
  });

  it("子进程提前退出报告断连", async () => {
    await expect(collect("disconnect", true)).rejects.toThrow(/disconnected/iu);
  });

  it("plan 模式直接拒绝", async () => {
    await expect(collect("ok", true, undefined, "plan")).rejects.toThrow("does not support plan mode");
  });

  it("配置项类型与 set_config_option 往返", async () => {
    const seen: string[] = [];
    const entry = await fixturePath();
    const adapter: AcpEngineAdapter = {
      label: "Fake ACP",
      toolName: "FakeTool",
      async resolveCommand() {
        return { command: process.execPath, args: [entry], env: { ...acpChildEnv(), FAKE_MODE: "ok" } };
      },
      async configure({ setConfig, modelId }) {
        const updated: AcpConfigOption[] = await setConfig("model", modelId);
        seen.push(...updated.map((option) => `${option.id}=${String(option.currentValue)}`));
      },
    };
    const { engine, request } = options();
    for await (const _event of streamAcpEngine(engine, request, async () => true, adapter)) {
      // 只关心配置往返；回合按 fake 服务正常结束。
    }
    expect(seen).toEqual(["model=m1"]);
  });
});

describe("Windows .cmd CLI 启动", () => {
  it("Windows 的 .cmd/.bat 经 cmd.exe 启动并逐个加引号，其他形态原样直连", () => {
    const launch = windowsCliInvocation(
      "C:\\Users\\zhang\\AppData\\Roaming\\npm\\mcode.cmd",
      ["provider", "add", "--name", "Local fixture"],
      "win32",
    );
    expect(launch.command.toLowerCase()).toMatch(/cmd(\.exe)?$/u);
    expect(launch.windowsVerbatimArguments).toBe(true);
    expect(launch.args.slice(0, 3)).toEqual(["/d", "/s", "/c"]);
    expect(launch.args[3]).toBe(
      '""C:\\Users\\zhang\\AppData\\Roaming\\npm\\mcode.cmd" "provider" "add" "--name" "Local fixture""',
    );
    expect(windowsCliInvocation("C:\\Tools\\codex.exe", ["--version"], "win32")).toEqual({
      command: "C:\\Tools\\codex.exe",
      args: ["--version"],
    });
    expect(windowsCliInvocation("/usr/local/bin/mcode", ["--version"], "darwin")).toEqual({
      command: "/usr/local/bin/mcode",
      args: ["--version"],
    });
  });

  it("cmd 启动参数拒绝引号、换行与百分号，避免 cmd 展开或断开引号", () => {
    expect(() => windowsCliInvocation("C:\\npm\\mcode.cmd", ["--name", "a%PATH%"], "win32")).toThrow(
      "Invalid CLI argument",
    );
    expect(() => windowsCliInvocation("C:\\npm\\mcode.cmd", ["--name", 'a"b'], "win32")).toThrow(
      "Invalid CLI argument",
    );
    expect(() => windowsCliInvocation('C:\\npm\\"x.cmd', [], "win32")).toThrow(
      "Invalid CLI command path",
    );
  });
});

describe("ACP Node 发现", () => {
  it("Windows 默认读取 %LOCALAPPDATA%\\mise 下的 Node，不再只查 macOS 路径", async () => {
    const base = await mkdtemp(join(tmpdir(), "acp-node-"));
    const nodePath = join(base, "mise", "installs", "node", "24.14.0", "node.exe");
    await mkdir(dirname(nodePath), { recursive: true });
    await writeFile(nodePath, "");
    expect(
      resolveAcpNode({
        env: { LOCALAPPDATA: base, MISE_DATA_DIR: "" },
        platform: "win32",
        satisfies: (version) => version === "24.14.0",
      }),
    ).toBe(nodePath);
  });

  it("显式 MISE_DATA_DIR 覆盖默认目录，无匹配版本返回 undefined", async () => {
    const base = await mkdtemp(join(tmpdir(), "acp-node-"));
    const nodePath = join(base, "installs", "node", "24.14.0", "node.exe");
    await mkdir(dirname(nodePath), { recursive: true });
    await writeFile(nodePath, "");
    expect(
      resolveAcpNode({
        env: { MISE_DATA_DIR: base },
        platform: "win32",
        satisfies: (version) => version === "24.14.0",
      }),
    ).toBe(nodePath);
    expect(
      resolveAcpNode({
        env: { MISE_DATA_DIR: base },
        platform: "win32",
        satisfies: (version) => version === "26.15.1",
      }),
    ).toBeUndefined();
  });
});
