# fenjue-mobile-tools

意图：构建手机内嵌Web资源，并验证Dart与桌面设备加密协议互操作。

- bundle_web从仓库packages/web构建专用native入口，生成Flutter assets声明；产物不提交。
- verify_node_interop直接导入桌面加密实现，只处理随机/固定测试身份，不读生产凭据。
- 命令退出0只说明对应构建/密码学探针通过，不代表手机远控业务验收通过。
- TypeScript架构检查覆盖工具脚本及跨包边界；Dart由flutter analyze与运行时探针单独检查。
- mobile_provider_fixture仅在外置盘隔离桌面目录配置合成模型上游，复用仓库回放器；退出恢复原配置，不处理生产凭据。

## Windows目标验收

- run_android_e2e允许通过FENJUE_E2E_CDP_URL连接SSH转发的隔离Windows实例；仍强制目标入站端口47319，拒绝生产实例。
- mobile_provider_fixture允许FENJUE_E2E_ROOT指定独立验收根；配置只允许位于其desktop-home下，输出只位于provider下。Windows使用本机loopback模型夹具，Android状态探针通过SSH转发访问；不得共享原工作区node_modules或配置。
- 缺省路径保持Mac外置盘目录。文件URL必须使用平台转换，避免Windows盘符路径失真。

- run_android_e2e的FENJUE_E2E_STORAGE_ONLY场景验证实际WebView在返回设备页再打开后的同origin存储；只写验收标记，不修改目标模型、任务或Host配置。

- verify_android_restart.mjs默认驱动emulator-5556，也可通过FENJUE_ANDROID_DEVICE指定ADB设备序列号；使用普通APK及47319隔离桌面，要求设备页为空目录且默认手机名称，绝不清空App数据。每次先删除旧XML再导出新层级，暂时无根节点时在原截止时间内重试；解析XML属性时解码标准实体，完整码核验后才提交。强制停止、冷启动、重新握手和最终在线撤销均须真实完成，失败不作通过证据。

- verify_pairing_qr.mjs仅驱动47319隔离桌面的配对设置，默认先确认无未提交输入再重载隔离Renderer；`FENJUE_E2E_QR_NO_RELOAD=1`只检查当前隔离Renderer并原位生成短时码，避免重载当前有未提交输入的设置页。可选输出到外置私有夹具目录，仅包含PNG及期望摘要/过期时间；不输出配对码。二维码识别须由Android扫描器实际验证，DOM中有img不等于识别通过。

普通APK探针可通过`FENJUE_E2E_UI_APPROVAL=1`改走真实桌面批准按钮：只匹配本轮设备名与新令牌对应的pairRequestId，不批准其他请求。MutationObserver在匹配后或finally清理，不改变生产配对状态所有者。

`verify_android_scan.mjs`默认驱动emulator-5556，也可通过FENJUE_ANDROID_DEVICE指定ADB设备序列号；使用已有普通APK操作：需要已授权相机、三输入框空目录页及`FENJUE_E2E_QR_FIXTURE_DIR`中的新鲜expected.json。先清空码再点击扫码，读取新UI层级校验原码哈希，不注入结果、不批准配对、不安装卸载或修改系统权限；finally删除模拟器临时XML。相机图像由测试环境预先提供。

`verify_android_gallery_scan.mjs`使用同一短时桌面PNG夹具，不安装/卸载应用、不清空数据或批准配对；将图片暂存到设备Pictures并打开扫码页的系统相册选择器，等待用户选择实际图片后核对配对表单回填的SHA-256。取消或超时不会报告通过，finally清理设备临时图片和XML。

`verify_desktop_session.mts --check-v1-admission`用签名绑定`clientRole=controller`的临时手机身份，先尝试旧v1握手：必须在服务端发hello前拒绝；随后同一身份的v2 bootstrap/bridge应正常通过。探针不发送桌面RPC，finally撤销临时配对；拒绝不能以连接超时冒充。

`FENJUE_E2E_STABILITY_ONLY=1`为10分钟空闲WSS观察后接任务/审批的独立验收模式。原生closed/ready事件不得新增，结束后必须完成真实Host/CLI业务；仅跑计时不能判通过。长测沿用现有短时私有define文件及finally撤销，不把探针令牌写入仓库。

`FENJUE_E2E_RECONCILE_ONLY=1`仅使用LAN47319隔离流，不能与relay-only合用。驱动支持带本轮token的drop-inbound/status/restore；只挂本轮INPUT链，不拦出站，返回实际DROP包计数。mobile_provider_fixture新增/send-status只返回专用合成fixture的请求数，不返回输入或凭据。页面内临时扣住精确sendText帧再放行一次，结束恢复stringify钩子与内核规则，失败不算未知ACK已验证。

`FENJUE_E2E_FAILOVER_ONLY=1`与relay-only互斥：ZP2保留LAN入口，手机使用内置WSS，目标配置同一中继；驱动中的FENJUE_E2E_RELAY_URL仅配置隔离桌面并校验与手机内置值一致。network/drop在此模式持续保留47319双向阻断，Dart场景不提前restore；必须在确认LAN仍不可达时恢复首页并执行任务/审批，Root驱动finally清除规则。

`FENJUE_E2E_ATTACHMENT_ONLY=1`只跑paired Composer附件验收：完成真实Android配对与任务页后打开系统文件选择器，人工选择一张照片和一个普通文件；Dart E2E必须确认WebView收到两种File、上传完成后才允许发送，目标会话出现回复与两个附件名。仅对47319隔离桌面运行；测试后runner按既有finally撤销本轮临时配对。

## Android 增量发布

`mobile_update_release.mjs <已签名APK> <不可变平台URL/> <输出目录>`先用Android build-tools验证APK签名并提取包名/版本，再生成gear32-v1分块清单与Ed25519签名；私钥仅从本机私有文件读取，不写入产物。输出签名包含`signatures/<清单摘要>.sig`，发布时先追加该文件，最后原子切换latest.json，禁止清理历史签名/APK。

`dart run tool/verify_updates.dart`只生成临时随机源包及临时密钥，在本机HTTP服务验证真实Range、偏移复用、签名篡改拒绝、坏块/忽略Range/源包缺失的单次整包回退和坏整包拒绝，finally清理夹具。它不替代正式签名APK与系统安装器的真机升级验收。
