// 会话行 → Markdown 的纯函数（规则见 documents/方案设计/会话导出Markdown方案.md §3.3、§3.4）。
// 不做 IO、不取数：工具原件与附件图片的字节由编排层（collectConversationExport）取回后
// 作为「已解析的内容」交给这里，渲染器只负责排版。
import type {
  ConversationRow,
  HookInvocationRow,
  TimelineMarkerPayload,
  ToolCallRow,
  TurnHeaderRow,
  UserInputRow,
} from "@zcode/shared/zcode-protocol-v4";
import { pairSubagentRows } from "@/v4/conversationAssistantWorkItems.js";
import type { AssistantWorkRow } from "@/v4/conversationTurnFlowItems.js";

/**
 * 文档内的全部用语。由调用方按界面语言填充——渲染器是纯函数，不读 i18n / React context，
 * 与 formatAssistantSummaryStatistics(intl, …) 接收 intl 同构。带占位符的条目用 {name} 形式。
 */
export interface ConversationExportLabels {
  user: string;
  assistant: string;
  reasoning: string;
  /** {seconds} */
  reasoningWithDuration: string;
  toolCall: string;
  toolInput: string;
  toolOutput: string;
  subagent: string;
  /** {index} */
  turn: string;
  attachments: string;
  /** {name} {mime} {bytes} */
  attachmentEntry: string;
  /** {bytes}；工具输出已截断且原件不可恢复 */
  outputTruncatedUnavailable: string;
  /** {path}；命令输出过长，协议只带有界头部，完整输出在本机的这个文件里 */
  outputBashTruncated: string;
  /**
   * Bash 完整输出取不回来时的标注（文件已被系统清理 / 当初就没有落盘 / 旧 CLI 不支持查询）。
   * 前一句沿用 outputBashTruncated 的开头（「以下只是开头部分」），后面如实说明文件已不在。
   */
  bashOutputFileGone: string;
  /** {reason}；附件图片读取失败，未内嵌到文档里 */
  imageNotEmbedded: string;
  /** imageNotEmbedded 的 {reason}：读取被拒或文件已不在 */
  imageFailureUnavailable: string;
  /** imageNotEmbedded 的 {reason}：读取过程中数据前后不一致 */
  imageFailureInconsistent: string;
  toolInProgress: string;
  /** {code} {message} */
  toolError: string;
  toolCancelled: string;
  assistantInterrupted: string;
  assistantFailed: string;
  /** {origin}；非 realUser 来源的用户输入 */
  inputOrigin: string;
  /** {kind} */
  unreadableRow: string;
  /** {activeSeconds} {outputTokens} {additions} {deletions} {files}；各值可能为空串 */
  turnStats: string;
  // timelineMarker
  /** {origin} {status} */
  markerCompact: string;
  /** {sessionId} {rowId} */
  markerForkNotice: string;
  /** {sessionId} */
  markerForkCreated: string;
  /** {from} {to} */
  markerModelChange: string;
  /** {path} */
  markerWorktreeCreated: string;
  /** {objective} */
  markerGoalSet: string;
  /** {iteration} {outcome} {detail} */
  markerGoalVerify: string;
  /** {attempt} {reason} */
  markerRetry: string;
  /** {checkpointId} */
  markerCheckpointRestored: string;
  // hookInvocation
  /** {event} {state} */
  hookSummary: string;
  /** {name} {state} {outcome} {seconds}；outcome / seconds 可能为空串 */
  hookExecution: string;
  // artifact
  /** {name} {type} {bytes} {sha256} */
  artifactEntry: string;
}

/**
 * 图片没内嵌的原因。用稳定的分类键而不是原始错误文本：后者可能带本机路径，不该写进导出文档。
 * - unavailable：读取被拒或文件不在了（CLI 抛错）。
 * - inconsistent：读到一半数据前后不一致（大小或类型变了、offset 错位、空块）。
 */
export type ImageEmbedFailure = "unavailable" | "inconsistent";

/** 文档结构：会话 #、轮 ##、角色 ###；子代理会话内各降一级（depth = 2 时轮 ###、角色 ####）。 */
const TURN_HEADING_OFFSET = 1;
const ROLE_HEADING_OFFSET = 2;
const MAX_HEADING_LEVEL = 6;

/** 标题；超过六级后改用加粗文本（Markdown 没有七级标题）。 */
function headingOrBold(level: number, text: string): string {
  return level <= MAX_HEADING_LEVEL ? `${"#".repeat(level)} ${text}` : `**${text}**`;
}

/** 代码块围栏比内容里最长的连续反引线多一根，避免用户内容提前闭合代码块。 */
function codeFence(content: string): string {
  let longest = 0;
  let current = 0;
  for (const char of content) {
    if (char === "`") {
      current += 1;
      if (current > longest) longest = current;
    } else {
      current = 0;
    }
  }
  return "`".repeat(Math.max(3, longest + 1));
}

export function codeBlock(language: string, content: string): string {
  const fence = codeFence(content);
  return `${fence}${language}\n${content.endsWith("\n") ? content : `${content}\n`}${fence}`;
}

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB"] as const;

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return String(bytes);
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  return `${unitIndex === 0 ? value : value < 10 ? value.toFixed(1) : Math.round(value)} ${BYTE_UNITS[unitIndex]}`;
}

/** 把 {key} 占位符替换成值；渲染器自己拼，不依赖 IntlInstance，便于纯函数验证。 */
function fill(template: string, values: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/gu, (match, key: string) =>
    Object.hasOwn(values, key) ? String(values[key]) : match,
  );
}

const ACTIVE_TOOL_STATUSES = new Set<ToolCallRow["status"]>([
  "inputStreaming",
  "pendingApproval",
  "running",
]);

/** 单条工具行所需的、已由编排层取回的内容。 */
export interface RenderedToolContent {
  /** 截断且可恢复时 = 原件解码后的文本；未截断时编排层不提供（直接用行上的 output.text）。 */
  output?: string;
  /** 截断且原件不可恢复时的原始字节数；有值即写「已被截断，原件不可恢复」说明。 */
  truncatedUnavailableBytes?: number;
  /**
   * 为 true 时正文位置输出 STREAMED_ARTIFACT_PLACEHOLDER：原件由编排层逐块直写文件
   * （不经过渲染器、不在内存里攒整份）。编排层把这一行的渲染结果按占位符切成头/尾两段。
   */
  streamed?: boolean;
  /**
   * Bash 调用的完整输出由编排层经 v4/conversation/bashOutputRead 逐块直写（占位符机制同 streamed）。
   * 与 streamed 分开记：两者的取数查询不同，且 Bash 行在 streamed 之下有自己的渲染分支（display）。
   * 有值时不写 outputBashTruncated——下面紧跟的就是全文，那句「保存在本机」既多余又可能不实。
   */
  bashOutputStreaming?: boolean;
  /**
   * Bash 完整输出取不回来（文件已被系统清理 / 当初就没有落盘 / 旧 CLI 不支持查询）。
   * 有值时仍写行上的开头部分，并如实标注完整输出已不在本机——不再说「保存在本机：{path}」。
   */
  bashOutputUnavailable?: boolean;
}

/**
 * 流式原件在渲染结果里的占位。含 NUL 字节——Markdown 正文、JSON 入参与工具输出都不可能
 * 含 NUL（投影文本来自 UTF-8 解码），所以不会被内容撞上。
 */
export const STREAMED_ARTIFACT_PLACEHOLDER = "\u0000zcode-export-streamed-artifact\u0000";

/**
 * 流式原件用的代码块围栏。普通代码块的围栏按内容最长反引线 + 1 算；流式写无法预知整份
 * 内容，取一个远超任何合理输出的固定长度（128 根）。
 */
export const STREAMED_ARTIFACT_FENCE = "`".repeat(128);

export interface RenderConversationInput {
  /** 该会话的行（按 rowId 升序）。 */
  rows: readonly ConversationRow[];
  labels: ConversationExportLabels;
  /** 会话层级：顶层 = 1，其子代理 = 2，依此类推。决定标题级别。 */
  depth: number;
  /** 顶层会话的标题；depth > 1 时忽略（子会话标题由父级写在 Agent 工具行下）。 */
  title?: string;
  /** 顶层会话的文档头（导出时间 / 工作区 / 会话 ID），排在标题之后；depth > 1 时忽略。 */
  headerMeta?: string;
  /** toolCallId → 已取回的工具输出。 */
  toolContent?: ReadonlyMap<string, RenderedToolContent>;
  /** userInput 行内嵌的图片 data URL；键 = `${rowId}\0${attachmentIndex}`。 */
  imageDataUrls?: ReadonlyMap<string, string>;
  /** 读取失败、未内嵌的图片及原因；键同上。有值时在该图片的清单行下写明，不静默。 */
  imageFailures?: ReadonlyMap<string, ImageEmbedFailure>;
  /** 没配对到 Agent 工具行、也没有 childSessionId 可下钻的 subagent 行（rowId → 说明文字）。 */
  orphanSubagentNotes?: ReadonlyMap<number, string>;
}

function isAssistantWorkRow(row: ConversationRow): row is AssistantWorkRow {
  return row.kind !== "turnHeader" && row.kind !== "userInput";
}

/**
 * 图片在 imageDataUrls / imageFailures 里的键。导出给编排层：两边必须算出同一个键，
 * 格式只能有一处定义。
 */
export function imageKey(rowId: number, index: number): string {
  return `${rowId}\0${index}`;
}

/** 失败分类 → 读者能懂的一句话。 */
function imageFailureReason(
  failure: ImageEmbedFailure | undefined,
  labels: ConversationExportLabels,
): string {
  return failure === "inconsistent" ? labels.imageFailureInconsistent : labels.imageFailureUnavailable;
}

function renderUserInput(row: UserInputRow, input: RenderConversationInput): string {
  const { labels } = input;
  const parts: string[] = [headingOrBold(input.depth + ROLE_HEADING_OFFSET, labels.user)];
  // epilogueStart 之后的引擎附加文本照常导出：导出是完整记录，不做界面上的折叠。
  if (row.origin !== "realUser") {
    parts.push(`> ${fill(labels.inputOrigin, { origin: row.origin })}`, row.text);
  } else if (row.text) {
    parts.push(row.text);
  }
  const attachments = row.attachments ?? [];
  if (attachments.length > 0) {
    const lines = [labels.attachments];
    attachments.forEach((attachment, index) => {
      lines.push(
        `- ${fill(labels.attachmentEntry, {
          name: attachment.fileName,
          mime: attachment.mime,
          bytes: formatBytes(attachment.bytes),
        })}`,
      );
      const key = imageKey(row.rowId, index);
      const dataUrl = input.imageDataUrls?.get(key);
      if (dataUrl) lines.push(`  ![${attachment.fileName}](${dataUrl})`);
      else if (input.imageFailures?.has(key)) {
        // 图片读不到：以前是静默跳过（导出成功但少一张图，读者无从得知）。现在如实写明。
        // 只说分类原因，不写原始错误文本——那可能带本机路径。
        const failure = input.imageFailures.get(key);
        lines.push(
          `  - ${fill(labels.imageNotEmbedded, { reason: imageFailureReason(failure, labels) })}`,
        );
      }
    });
    parts.push(lines.join("\n"));
  }
  return parts.join("\n\n");
}

function renderToolInput(row: ToolCallRow): string {
  if (row.input !== undefined) {
    let serialized: string;
    try {
      serialized = JSON.stringify(row.input, null, 2) ?? String(row.input);
    } catch {
      serialized = String(row.input);
    }
    return codeBlock("json", serialized);
  }
  return row.inputText ? codeBlock("text", row.inputText) : "";
}

/** file_diff 类 display 额外输出为 diff 代码块（行上的 output.text 只是摘要）。 */
function renderFileDiff(
  display: Extract<NonNullable<ToolCallRow["output"]>["display"], { kind: "file_diff" }>,
): string {
  const lines: string[] = [];
  for (const hunk of display.structuredPatch) {
    lines.push(
      `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`,
    );
    lines.push(...hunk.lines);
  }
  return lines.length > 0 ? codeBlock("diff", `${lines.join("\n")}\n`) : "";
}

function renderToolCall(row: ToolCallRow, input: RenderConversationInput): string {
  const { labels } = input;
  const parts: string[] = [
    headingOrBold(input.depth + ROLE_HEADING_OFFSET, `${labels.toolCall}: ${row.toolName}`),
  ];
  const toolInput = renderToolInput(row);
  if (toolInput) parts.push(`**${labels.toolInput}**`, toolInput);

  if (ACTIVE_TOOL_STATUSES.has(row.status)) {
    // 进行中的工具不取原件（终态才落盘）；输出预览照行上的现状导出。
    parts.push(`_${labels.toolInProgress}_`);
    const preview = row.outputPreview?.fullText ?? row.outputPreview?.text;
    if (preview) parts.push(codeBlock("text", preview));
    return parts.join("\n\n");
  }

  // 终态：先写状态标注，再统一给出「输出」小标题（方案 §3.4：入参 / 输出两段）。
  if (row.status === "error") {
    parts.push(
      `_${fill(labels.toolError, { code: row.error?.code ?? "error", message: row.error?.message ?? "" })}_`,
    );
  } else if (row.status === "cancelled") {
    parts.push(`_${labels.toolCancelled}_`);
  }
  const content = input.toolContent?.get(row.toolCallId);
  if (content?.truncatedUnavailableBytes !== undefined) {
    parts.push(
      `> ⚠ ${fill(labels.outputTruncatedUnavailable, {
        bytes: formatBytes(content.truncatedUnavailableBytes),
      })}`,
    );
  }
  const display = row.output?.display;
  const bashOutput = display?.kind === "bash_output" ? display : undefined;
  const bashOutputStreaming = content?.bashOutputStreaming === true;
  if (bashOutput?.truncated && !bashOutputStreaming) {
    // 修复原因：Bash 大输出的 output.text 是给模型看的 <persisted-output> 包装（约 2 KB），
    // 面向用户的内容在 display（bash_output：有界头部 + 真实截断事实 + 全量文件路径）。
    // 此前只读 output.text，导出的是模型包装而不是用户在界面看到的内容，也没有任何截断说明。
    // 协议明示原始文件不进协议（shared/bash-output-display.ts），这里如实说明，不把头部伪装成全部。
    // 走流式时不写：下面紧跟的就是全文。
    if (content?.bashOutputUnavailable) {
      // 完整输出取不回来：保留「以下只是开头部分」的提醒，但如实说明文件已不在本机——
      // 原文案「完整输出保存在本机：{path}」在这种时候是假的。
      parts.push(`> ⚠ ${labels.bashOutputFileGone}`);
    } else {
      parts.push(
        `> ⚠ ${fill(labels.outputBashTruncated, {
          path: bashOutput.outputPath ?? "",
        })}`,
      );
    }
  }
  if (content?.bashOutputUnavailable && !bashOutput) {
    // 后台命令的启动回执：行上没有 display（bash-result-display.ts 对 backgrounded 不产出），
    // 正文只有那句「Output is being written to: …」。完整输出读不到时如实标注，不留下假的指引。
    parts.push(`> ⚠ ${labels.bashOutputFileGone}`);
  }
  if (
    content?.streamed ||
    bashOutputStreaming ||
    row.output?.text ||
    display?.kind === "file_diff" ||
    bashOutput
  ) {
    parts.push(`**${labels.toolOutput}**`);
  }
  if (bashOutputStreaming) {
    if (!bashOutput && row.output?.text) {
      // 后台命令的启动回执：原样保留（它是这次调用的事实记录，含任务 ID），全文跟在后面。
      parts.push(row.output.text);
    }
    // Bash 完整输出由编排层逐块直写：这里只给代码块骨架，占位符标记正文位置。
    parts.push(
      `${STREAMED_ARTIFACT_FENCE}text\n${STREAMED_ARTIFACT_PLACEHOLDER}\n${STREAMED_ARTIFACT_FENCE}`,
    );
  } else if (bashOutput) {
    // bash_output 的正文以 display 为准（用户可见的那一份），不取 output.text。
    if (bashOutput.output) parts.push(codeBlock("text", bashOutput.output));
  } else if (content?.streamed) {
    // 原件由编排层逐块直写：这里只给代码块骨架，占位符标记正文位置。
    parts.push(
      `${STREAMED_ARTIFACT_FENCE}text\n${STREAMED_ARTIFACT_PLACEHOLDER}\n${STREAMED_ARTIFACT_FENCE}`,
    );
  } else {
    const output = content?.output ?? row.output?.text ?? "";
    if (output) parts.push(codeBlock("text", output));
  }
  if (display?.kind === "file_diff") parts.push(renderFileDiff(display));
  return parts.join("\n\n");
}

function renderTurnStats(row: TurnHeaderRow, labels: ConversationExportLabels): string {
  const changes = row.fileChanges;
  const hasChanges = changes !== undefined && changes.files > 0;
  const hasStats =
    row.activeMs !== undefined || row.outputTokens !== undefined || hasChanges;
  return hasStats
    ? `*${fill(labels.turnStats, {
        activeSeconds: row.activeMs === undefined ? "" : Math.round(row.activeMs / 1000),
        outputTokens: row.outputTokens ?? "",
        additions: hasChanges ? changes.additions : "",
        deletions: hasChanges ? changes.deletions : "",
        files: hasChanges ? changes.files : "",
      })}*`
    : "";
}

function renderTimelineMarker(
  marker: TimelineMarkerPayload,
  labels: ConversationExportLabels,
): string {
  switch (marker.type) {
    case "compact":
      return `> ${fill(labels.markerCompact, { origin: marker.origin, status: marker.status })}`;
    case "forkNotice":
      return `> ${fill(labels.markerForkNotice, {
        sessionId: marker.parentSessionId,
        rowId: marker.parentRowId,
      })}`;
    case "forkCreated":
      return `> ${fill(labels.markerForkCreated, { sessionId: marker.childSessionId })}`;
    case "modelChange":
      // 两个 modelChange 成员：带 from 的，和显式 ∅→X（from 为 never/undefined）的。
      return `> ${fill(labels.markerModelChange, {
        from: "fromModel" in marker ? (marker.fromModel ?? "") : "",
        to: marker.toModel,
      })}`;
    case "worktreeCreated":
      return `> ${fill(labels.markerWorktreeCreated, { path: marker.path })}`;
    case "goalSet":
      return `> ${fill(labels.markerGoalSet, { objective: marker.objective })}`;
    case "goalVerify":
      return `> ${fill(labels.markerGoalVerify, {
        iteration: marker.iteration,
        outcome: marker.outcome,
        detail: marker.detail ?? "",
      })}`;
    case "retryNotice":
      return `> ${fill(labels.markerRetry, { attempt: marker.attempt, reason: marker.reasonCode })}`;
    case "checkpointRestored":
      return `> ${fill(labels.markerCheckpointRestored, { checkpointId: marker.checkpointId })}`;
  }
}

function renderHookInvocation(row: HookInvocationRow, labels: ConversationExportLabels): string {
  const lines = row.executions.map((execution) =>
    fill(labels.hookExecution, {
      name: execution.displayName,
      state: execution.state,
      outcome: execution.outcome ?? "",
      seconds:
        execution.durationMs === undefined ? "" : Math.round(execution.durationMs / 1000),
    }),
  );
  return `<details><summary>${fill(labels.hookSummary, {
    event: row.hookEventName,
    state: row.state,
  })}</summary>\n\n${lines.join("\n")}\n</details>`;
}

/** 逐行渲染的一片产出。row = null 表示文档头（标题 / 元信息）。 */
export interface RenderedConversationPiece {
  row: ConversationRow | null;
  markdown: string;
}

/**
 * 逐行渲染一个会话，每产出一行的 Markdown 片段就让出，并带上**这一行本身**——
 * 编排层据 row 决定后续动作（流式取原件 / 展开配对的子会话），不需要从文本反查。
 * depth = 1 是顶层会话；子代理会话以更大的 depth 由编排层递归调用。
 * 行内 switch 不带 default：协议新增行类型时这里编译失败，强制显式决定导出方式
 * （与 conversationSharePublicProjection.ts 的 projectRow 同一闸门写法）。
 */
export function* renderConversationRows(
  input: RenderConversationInput,
): Generator<RenderedConversationPiece> {
  const { rows, labels, depth } = input;
  // 与界面同一份配对规则（按 parentToolCallId 精确配对），不另写，避免两处漂移。
  const { claimedSubagentRowIds } = pairSubagentRows(rows.filter(isAssistantWorkRow));
  if (depth === 1) {
    yield { row: null, markdown: `# ${input.title ?? ""}`.trimEnd() };
    if (input.headerMeta) yield { row: null, markdown: input.headerMeta };
  }
  let turnIndex = 0;
  for (const row of rows) {
    switch (row.kind) {
      case "turnHeader": {
        turnIndex += 1;
        const stats = renderTurnStats(row, labels);
        yield {
          row,
          markdown: `${headingOrBold(depth + TURN_HEADING_OFFSET, fill(labels.turn, { index: turnIndex }))}${
            stats ? `\n${stats}` : ""
          }`,
        };
        break;
      }
      case "userInput":
        yield { row, markdown: renderUserInput(row, input) };
        break;
      case "assistantText": {
        const stateNote =
          row.state === "interrupted"
            ? labels.assistantInterrupted
            : row.state === "failed"
              ? labels.assistantFailed
              : "";
        const text = row.text ? (stateNote ? `_${stateNote}_\n\n${row.text}` : row.text) : "";
        yield {
          row,
          markdown: [headingOrBold(depth + ROLE_HEADING_OFFSET, labels.assistant), text]
            .filter(Boolean)
            .join("\n\n"),
        };
        break;
      }
      case "reasoning": {
        const summary =
          row.durationMs !== undefined
            ? fill(labels.reasoningWithDuration, { seconds: Math.round(row.durationMs / 1000) })
            : labels.reasoning;
        const body = row.text.endsWith("\n") ? row.text : `${row.text}\n`;
        yield {
          row,
          markdown: `<details><summary>${summary}</summary>\n\n${body}</details>`,
        };
        break;
      }
      case "toolCall":
        yield { row, markdown: renderToolCall(row, input) };
        break;
      case "subagent": {
        // 已配对的 subagent 行内容并入 Agent 工具行（由编排层在 Agent 行之后展开）。
        if (claimedSubagentRowIds.has(row.rowId)) break;
        const note = input.orphanSubagentNotes?.get(row.rowId);
        const title = headingOrBold(
          depth + ROLE_HEADING_OFFSET,
          `${labels.subagent}: ${row.subagentType}`,
        );
        yield { row, markdown: note ? `${title}\n\n${note}` : title };
        break;
      }
      case "artifact":
        yield {
          row,
          markdown: `- ${fill(labels.artifactEntry, {
            name: row.displayName,
            type: row.artifactType,
            bytes: formatBytes(row.sizeBytes),
            sha256: row.sha256.slice(0, 12),
          })}`,
        };
        break;
      case "hookInvocation":
        yield { row, markdown: renderHookInvocation(row, input.labels) };
        break;
      case "timelineMarker":
        yield { row, markdown: renderTimelineMarker(row.marker, labels) };
        break;
      case "unreadable":
        // 不静默丢弃：原位写明，读者知道这里少了东西以及少的是什么类型。
        yield {
          row,
          markdown: `> ⚠ ${fill(labels.unreadableRow, { kind: row.sourceKind })}`,
        };
        break;
    }
  }
}

/** 整个会话渲染成一份字符串（不含流式原件与子会话展开）。片段之间空一行分隔，结尾保证换行。 */
export function renderConversation(input: RenderConversationInput): string {
  const parts = [...renderConversationRows(input)].map((piece) => piece.markdown);
  const joined = parts.join("\n\n");
  return joined.endsWith("\n") ? joined : `${joined}\n`;
}
