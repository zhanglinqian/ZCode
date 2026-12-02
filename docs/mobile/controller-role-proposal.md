# Flutter Android 首版控制端角色收口提案

状态：产品规则已确认（Android 仅作为控制端），协议与权限代码已施工；正式桌面运行时升级后的真机重配验收待完成。2026-12-02。

## 已确认事实

`verify_desktop_session.mts --check-v1-admission`在47319隔离桌面创建临时Android配对身份，仅发送旧v1 hello，实际收到并校验了目标v1 hello，随后按预期失败：`paired mobile identity admitted to desktop v1 attachment`。finally已撤销该临时配对。

源码中该分支会在返回hello前向Host发送`AttachServicePort`，`clientMode=desktop-continuous`。目录仅记录公钥/平台，没有配对能力授权；v2签名中的mobile类型只约束本次v2连接，不能约束同一密钥改走v1。探针没有发送桌面业务RPC，未验证任何敏感数据读取。

## 已确认的首版产品规则

Flutter手机仅控制电脑，不提供被控Host。配对申请显式声明`clientRole: "controller"`，桌面允许对话框显示“仅控制端”。该限制随批准的公钥身份持久化，由Main唯一管理，不能根据android平台名推导权限。

旧电脑对等配对保留现有v1语义：没有clientRole字段即旧协议；新字段只能取controller，不提供请求端自助提升为Host的标记。手机必须使用新签名格式，删除或篡改字段会验签失败；旧端不支持时明确失败，不回退为v1配对。此前调试手机配对没有角色，需移除后重新配对；不按平台自动改写历史授权。

同一已有身份的重复申请不改变原授权。申请角色与已存角色不一致时明确拒绝，不能返回accepted却继续保留更宽的旧授权；已有legacy调试身份请求controller也应提示先撤销重配。要改变授权，须先由桌面撤销，再重新生成码、批准；不能因收到新的握手或配对申请扩大原权限。

## 所有者、接口与兼容

- Shared：requester及record新增可选clientRole，严格enum；角色存在时使用`zcode-paired-pair/v2`签名域并绑定controller字段。缺省时保留v1原文，旧桌面签名不变。
- Flutter：LAN和WSS复用一份requester/签名构造，均声明controller。私钥仍留在原生安全存储。
- Relay：验证新签名域和角色，原样转发申请；保存现有路由关系，不持业务状态。
- Main目录：批准后持久化role；inbound用单次目录读取取得公钥与角色，验签和授权都完成后才创建attachment。controller身份只能进v2受限terminal-client/web-remote-replayable，v1必须在发hello及创建Host端口前拒绝。
- Host出站：controller目标在打开物理流前永久拒绝，复用既有永久错误分类，避免旧目录残留引发重试。
- UI：仅控制端保留在已授权设备列表供改名/撤销，不列为可切换的被控电脑，不补登记Host。仅控制端标签不虚构在线状态；既有电脑状态来源保持不变。

```mermaid
sequenceDiagram
  participant P as Flutter
  participant R as Relay或LAN
  participant M as Main 配对目录唯一所有者
  participant U as 桌面批准UI
  participant H as 现有Host
  P->>R: 签名申请 clientRole=controller
  R->>M: 申请原文
  M->>U: 展示仅控制端并请求批准
  U->>M: 允许
  M->>M: 公钥和role一同持久化
  M-->>P: 已接受
  P->>M: 签名v2 hello
  M->>M: 原子读取授权、验签、校验代际
  M->>H: 现有受限replayable attachment
  P->>M: 同一身份尝试v1
  M-->>P: 关闭，不创建desktop attachment
```

## 实施与验收

1. 先补协议/工程工具回归，不新增App业务单测。Node/Dart/Go验证新签名互通、role移除/篡改拒绝及旧桌面v1签名原文不变。
2. Main真实探针：同一controller身份v1即时拒绝，v2 bootstrap/bridge/心跳/撤销通过；拒绝不能以超时算通过。
3. 真实桌面UI批准后，已授权列表显示controller，切换器没有此设备，目录不新增Host；手工残留目标不会重试连接。电脑对等配对仍可双向连接。
4. Mac和Windows目标分别复验Android LAN/WSS配对、任务发送、工具审批、重连与撤销；部署relay只在工程测试通过后进行。
5. 更新APK版本和证据清单，保留build2快照；真机/真实切网、并发输入对账和长时验证继续单列。

这属于配对信任规则收口。按AGENTS.md“发现设计缺陷时先与用户对齐”，确定规则后再修改生产协议。
