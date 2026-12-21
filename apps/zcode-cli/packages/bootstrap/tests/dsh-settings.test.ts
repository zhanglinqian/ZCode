import { expect,it } from "vitest";
import { codexManagementResultSchema } from "@zcode/shared/zcode-protocol-v4";
import { manageEngineSettings } from "../src/codex-engine/runtime-management.js";

it.runIf(process.env.FENJUE_TEST_DSH_SETTINGS === "1")("本机设置首次安装并复读 DSH", async () => {
  const settings = async () => {
    const data = codexManagementResultSchema.parse(await manageEngineSettings({action:"settings"}));
    if (data.kind !== "settings" || !data.dsh) throw Error("Missing DSH settings");
    return data.dsh;
  };
  const before = await settings();
  expect(before).toMatchObject({state:"missing",nodeReady:true,generation:0});
  const request = {action:"dshInstall",version:before.candidate,generation:before.generation} as const;
  expect(await manageEngineSettings(request)).toMatchObject({kind:"settings",dsh:{state:"installed",generation:1}});
  expect(await settings()).toMatchObject({version:before.candidate,state:"installed",generation:1});
},1800000);

it.runIf(process.env.FENJUE_TEST_DSH_REOPEN === "1")("独立进程重新读取已激活的 DSH", async () => {
  expect(await manageEngineSettings({action:"settings"})).toMatchObject({
    kind:"settings",dsh:{state:"installed",generation:1,version:"0.3.0-rc.4",nodeReady:true}
  });
});

it.runIf(process.env.FENJUE_TEST_EXTERNAL_DSH)("通过管理桥绑定已有 npm 安装", async () => {
  const before = await manageEngineSettings({action:"settings"});
  expect(before).toMatchObject({kind:"settings",dsh:{generation:0,state:"missing"}});
  const result = codexManagementResultSchema.parse(await manageEngineSettings({
    action:"externalRuntime",engine:"dsh",expected:0,directory:process.env.FENJUE_TEST_EXTERNAL_DSH!,
  }));
  expect(result).toMatchObject({kind:"settings",dsh:{generation:1,state:"installed"}});
});
