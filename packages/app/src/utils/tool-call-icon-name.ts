import type {
  McpToolIdentity,
  ToolCallDetail,
  ToolCallIconName,
} from "@getpaseo/protocol/agent-types";
import { isPaseoToolName } from "@getpaseo/protocol/tool-name-normalization";

export type ToolCallIcon = ToolCallIconName | "paseo";

const TOOL_DETAIL_ICON_NAMES: Record<ToolCallDetail["type"], ToolCallIcon> = {
  shell: "square_terminal",
  read: "eye",
  edit: "pencil",
  write: "pencil",
  search: "search",
  fetch: "search",
  worktree_setup: "square_terminal",
  sub_agent: "bot",
  plain_text: "wrench",
  plan: "brain",
  unknown: "wrench",
};

const ACP_KIND_ICON_NAMES: Partial<Record<string, ToolCallIcon>> = {
  execute: "square_terminal",
  read: "eye",
  edit: "pencil",
  delete: "pencil",
  move: "pencil",
  search: "search",
  fetch: "search",
  think: "brain",
};

export function resolveToolCallIconName(
  toolName: string,
  detail?: ToolCallDetail,
  mcp?: McpToolIdentity,
  metadata?: Record<string, unknown>,
): ToolCallIcon {
  const lowerName = toolName.trim().toLowerCase();

  if (detail?.type === "plain_text" && detail.icon) {
    return detail.icon;
  }

  // Thoughts are rendered through ToolCall with unknown detail payloads.
  if (lowerName === "thinking" && (!detail || detail.type === "unknown")) {
    return "brain";
  }
  if (lowerName === "speak") {
    return "mic_vocal";
  }
  if (isPaseoToolName(lowerName, mcp)) {
    return "paseo";
  }
  if (lowerName === "task") {
    return "bot";
  }

  if (!detail || detail.type === "unknown") {
    const kind = typeof metadata?.kind === "string" ? metadata.kind.trim().toLowerCase() : "";
    const kindIcon = ACP_KIND_ICON_NAMES[kind];
    if (kindIcon) {
      return kindIcon;
    }
  }

  if (detail) {
    return TOOL_DETAIL_ICON_NAMES[detail.type];
  }
  return "wrench";
}
