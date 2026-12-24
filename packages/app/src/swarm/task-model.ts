import { z } from "zod";
import type { AgentPermissionRequest } from "@getpaseo/protocol/agent-types";
import { deliveredArtifactSchema } from "./artifact-model";
import { i18n } from "@/i18n/i18next";
import { isFileLookingAssistantToken, parseAssistantFileLink } from "@/assistant-file-links/parse";
import { isImeComposingKeyboardEvent } from "@/utils/keyboard-ime";
import { isAbsolutePath } from "@/utils/path";
import { resolveWorkspaceFilePaths } from "@/workspace/file-open";

export function isSwarmActivitySubmitShortcut(event: {
  key: string;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  isComposing?: boolean;
  keyCode?: number;
  repeat?: boolean;
}) {
  return (
    event.key === "Enter" &&
    Boolean(event.ctrlKey || event.metaKey) &&
    !event.shiftKey &&
    !event.altKey &&
    !isImeComposingKeyboardEvent(event)
  );
}

const responseProfileSchema = z.enum(["decision", "steering", "discussion"]);
export type SwarmResponseProfile = z.infer<typeof responseProfileSchema>;
export const responseProfiles: Array<{ value: SwarmResponseProfile; labelKey: string }> = [
  { value: "decision", labelKey: "swarm.tasks.profiles.decision" },
  { value: "steering", labelKey: "swarm.tasks.profiles.steering" },
  { value: "discussion", labelKey: "swarm.tasks.profiles.discussion" },
];

const referenceSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("agent"),
    paseoAgentId: z.string(),
    qualifiedName: z.string(),
    workspaceId: z.string().nullable(),
    uri: z.string().optional(),
    label: z.string().optional(),
  }),
  // A seat whose first message has not started its agent: it opens as the seat, as from the
  // sidebar. The app makes these from links; hosts send agent references.
  z.object({
    kind: z.literal("seat"),
    seatId: z.string(),
    qualifiedName: z.string(),
    workspaceId: z.string().nullable(),
    uri: z.string().optional(),
    label: z.string().optional(),
  }),
  z.object({
    kind: z.literal("workspace"),
    workspaceId: z.string(),
    uri: z.string().optional(),
    label: z.string().optional(),
  }),
  z.object({
    kind: z.literal("task"),
    taskId: z.string(),
    workspaceId: z.string().optional(),
    uri: z.string().optional(),
    label: z.string().optional(),
  }),
  z.object({
    kind: z.literal("file"),
    workspaceId: z.string(),
    path: z.string(),
    uri: z.string().optional(),
    label: z.string().optional(),
  }),
]);
export type SwarmTaskReference = z.infer<typeof referenceSchema>;

const agentSchema = z.object({
  id: z.string(),
  // Null until the seat's first message starts its agent.
  paseoAgentId: z.string().nullable(),
  name: z.string(),
  qualifiedName: z.string().optional(),
  aliases: z.array(z.string()).default([]),
  roleClass: z.enum(["planner", "supervisor", "worker"]),
  reportsTo: z.string().nullable(),
  workspaceId: z.string().nullable(),
  retired: z.boolean(),
});
// A Task as the list shows it; its brief and Activities come with the Task's own read.
const taskSchema = z.object({
  id: z.string(),
  swarmId: z.string(),
  title: z.string(),
  status: z.string(),
  managerName: z.string(),
  workerNames: z.array(z.string()),
  createdBy: z.string(),
  updatedAt: z.string(),
  // Choices on the Task that wait for a human.
  attention: z.number(),
  // Absent while the Task is open, and on hosts from before resolutions.
  resolution: z.string().optional(),
  // Absent while the Task is open, and on hosts from before the board views.
  resolvedAt: z.string().optional(),
  resolvedBy: z.string().optional(),
  duplicateOf: z.string().optional(),
  supersededBy: z.string().optional(),
});
const activitySchema = z.object({
  id: z.string(),
  taskId: z.string(),
  actorName: z.string(),
  actorKind: z.enum(["agent", "human"]),
  replyTo: z.string().nullable(),
  responseProfile: responseProfileSchema.nullable(),
  kind: z.string(),
  body: z.string(),
  data: z.record(z.string(), z.unknown()),
  refs: z.array(referenceSchema),
  // Who the write reached; absent when it reached no one, and on hosts from before addressing.
  audience: z
    .array(z.object({ name: z.string(), as: z.enum(["to", "cc"]), why: z.string() }))
    .optional(),
  // The artifacts a delivery carried, as readers open them now; absent when none.
  deliveredArtifacts: z.array(deliveredArtifactSchema).optional(),
  createdAt: z.string(),
});
export const swarmHumanActivityReceiptSchema = activitySchema.extend({
  notificationWarning: z.string().optional(),
});
export const swarmTaskBoardSchema = z.object({
  statuses: z.array(z.string()),
  agents: z.array(agentSchema),
  tasks: z.array(taskSchema),
  // Swarm features the host supports; absent on hosts from before the list.
  features: z.array(z.string()).optional(),
});
export type SwarmTaskBoard = z.infer<typeof swarmTaskBoardSchema>;
export type SwarmTask = SwarmTaskBoard["tasks"][number];
export type SwarmTaskAgent = SwarmTaskBoard["agents"][number];

export const swarmTaskDetailSchema = z.object({
  task: z.object({
    id: z.string(),
    swarmId: z.string(),
    brief: z.string(),
    // Absent while the Task is open, and on hosts from before resolutions.
    resolution: z.string().optional(),
    duplicateOf: z.string().optional(),
    supersededBy: z.string().optional(),
    // When the brief last changed; absent on hosts from before it was recorded.
    briefUpdatedAt: z.string().optional(),
    // Who asked for the work; absent on older Tasks, which read as createdBy.
    requester: z.string().optional(),
    // The seat whose brief the owner has not confirmed yet.
    briefUnconfirmedBy: z.string().optional(),
  }),
  activities: z.array(activitySchema),
  // Earlier Activities the read left out; unanswered choices are always included.
  olderCount: z.number(),
  // Tasks closed as a duplicate of this one or superseded by it; absent on older hosts.
  absorbed: z
    .array(z.object({ id: z.string(), title: z.string(), resolution: z.string() }))
    .optional(),
});
export type SwarmTaskDetail = z.infer<typeof swarmTaskDetailSchema>;
export type SwarmActivity = SwarmTaskDetail["activities"][number];

export function defaultSwarmTaskScope(
  board: SwarmTaskBoard,
  workspaceId: string,
  activeAgentId?: string,
) {
  const visited = new Set<string>();
  let active = activeAgentId
    ? board.agents.find((agent) => agent.paseoAgentId === activeAgentId)
    : undefined;
  if (active?.workspaceId && active.workspaceId !== workspaceId) active = undefined;
  while (active && !visited.has(active.id)) {
    visited.add(active.id);
    if (!active.retired && active.roleClass !== "worker")
      return active.qualifiedName ?? active.name;
    active = active.reportsTo ? findSwarmTaskAgent(board.agents, active.reportsTo) : undefined;
  }
  const owners = board.agents.filter(
    (agent) => !agent.retired && agent.roleClass !== "worker" && agent.workspaceId === workspaceId,
  );
  return owners.length === 1 ? (owners[0].qualifiedName ?? owners[0].name) : "";
}

export function swarmTaskColumns(board: SwarmTaskBoard, tasks: readonly SwarmTask[]) {
  const declared = [...new Set(board.statuses)];
  const observed = [...new Set(tasks.map((task) => task.status))]
    .filter((status) => !declared.includes(status))
    .sort();
  return [...declared, ...observed].map((status) => ({
    status,
    tasks: tasks.filter((task) => task.status === status),
  }));
}

export function filterSwarmTasks(
  tasks: readonly SwarmTask[],
  statuses: readonly string[],
  search: string,
) {
  const text = search.trim().toLowerCase();
  return tasks.filter(
    (task) =>
      (statuses.length === 0 || statuses.includes(task.status)) &&
      (!text || `${task.id} ${task.title} ${task.managerName}`.toLowerCase().includes(text)),
  );
}

export function resolveSwarmTaskReference(
  uri: string,
  board: SwarmTaskBoard,
  workspaceIds: readonly string[],
): SwarmTaskReference | null {
  const match = /^paseo-swarm:\/\/(agent|workspace|task|file)\/([^?#]+)$/i.exec(uri);
  if (!match) return null;
  let segments: string[];
  try {
    segments = match[2].split("/").map(decodeURIComponent);
  } catch {
    return null;
  }
  if (segments.some((segment) => !segment)) return null;
  const kind = match[1].toLowerCase();
  if (kind === "agent" && segments.length === 1) {
    const agent = findSwarmTaskAgent(board.agents, segments[0]);
    if (!agent) return null;
    if (!agent.paseoAgentId) {
      return {
        kind: "seat",
        seatId: agent.id,
        qualifiedName: agent.qualifiedName ?? agent.name,
        workspaceId: agent.workspaceId,
      };
    }
    return {
      kind: "agent",
      paseoAgentId: agent.paseoAgentId,
      qualifiedName: agent.qualifiedName ?? agent.name,
      workspaceId: agent.workspaceId,
    };
  }
  if (kind === "task" && segments.length === 1) {
    const task = board.tasks.find((candidate) => candidate.id === segments[0]);
    if (!task) return null;
    const ownership = agentScope(board.agents, task.managerName, new Set(workspaceIds));
    if (ownership.workspaceId)
      return { kind: "task", taskId: task.id, workspaceId: ownership.workspaceId };
    return { kind: "task", taskId: task.id };
  }
  if (!workspaceIds.includes(segments[0])) return null;
  if (kind === "workspace" && segments.length === 1)
    return { kind: "workspace", workspaceId: segments[0] };
  if (kind !== "file" || segments.length < 2) return null;
  const path = segments.slice(1).join("/");
  if (!validReferencePath(path)) return null;
  return { kind: "file", workspaceId: segments[0], path };
}

// A path an agent wrote in inline code, as a link to that file in the author's workspace. A Task
// is read from other workspaces too, so a path resolves against the workspace of the seat that
// wrote it, never the reader's.
export function swarmArtifactHref(
  content: string,
  author: { workspaceId: string; workspaceRoot: string | null },
): string | null {
  const token = content.trim();
  if (!isFileLookingAssistantToken(token)) return null;
  const root = author.workspaceRoot ?? undefined;
  const target = parseAssistantFileLink(token, { workspaceRoot: root });
  if (!target) return null;
  let path: string | null = null;
  if (isAbsolutePath(target.path)) {
    if (!root) return null;
    path =
      resolveWorkspaceFilePaths({ path: target.path, workspaceRoot: root })?.relativePath ?? null;
  } else {
    path = target.path.replace(/^(\.\/)+/, "");
  }
  if (!path || !validReferencePath(path)) return null;
  const encoded = path.split("/").map(encodeURIComponent).join("/");
  return `paseo-swarm://file/${encodeURIComponent(author.workspaceId)}/${encoded}`;
}

function validReferencePath(path: string) {
  return (
    !path.startsWith("/") &&
    !path.includes("\\") &&
    !/^[a-z]:/i.test(path) &&
    path.split("/").every((part) => part && part !== "." && part !== "..")
  );
}

const choiceSchema = z.object({
  type: z.literal("choice"),
  prompt: z.string(),
  options: z
    .array(z.object({ id: z.string(), label: z.string(), description: z.string().optional() }))
    .min(1),
  responseProfiles: z.array(responseProfileSchema).min(1).optional(),
});
export function activityChoice(activity: SwarmActivity) {
  const result = choiceSchema.safeParse(activity.data.action);
  return result.success ? result.data : null;
}

export function findSwarmTaskAgent(agents: readonly SwarmTaskAgent[], reference: string) {
  // A short name can be shared by separate teams; only an unambiguous lookup can navigate.
  const id = agents.find((agent) => agent.paseoAgentId === reference);
  if (id) return id;
  const exact = agents.find((agent) => agent.qualifiedName === reference);
  if (exact) return exact;
  const matches = agents.filter(
    (agent) => agent.name === reference || agent.aliases.includes(reference),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

function agentScope(
  agents: readonly SwarmTaskAgent[],
  reference: string,
  knownWorkspaces: ReadonlySet<string>,
) {
  const agentIds = new Set<string>();
  let workspaceId: string | null = null;
  let agent = findSwarmTaskAgent(agents, reference);
  while (agent && !agentIds.has(agent.id)) {
    agentIds.add(agent.id);
    if (!workspaceId && agent.workspaceId && knownWorkspaces.has(agent.workspaceId))
      workspaceId = agent.workspaceId;
    agent = agent.reportsTo ? findSwarmTaskAgent(agents, agent.reportsTo) : undefined;
  }
  return { agentIds, workspaceId };
}

export function swarmTaskScopeOptions(
  board: SwarmTaskBoard,
  projectWorkspaceIds: readonly string[],
  knownWorkspaceIds: readonly string[],
) {
  const project = new Set(projectWorkspaceIds);
  const known = new Set(knownWorkspaceIds);
  const agents = board.agents.filter((agent) => {
    if (agent.retired || agent.roleClass === "worker") return false;
    const ownership = agentScope(board.agents, agent.qualifiedName ?? agent.name, known);
    return ownership.workspaceId !== null && project.has(ownership.workspaceId);
  });
  return [
    { value: "", label: i18n.t("swarm.tasks.project") },
    ...agents.map((agent) => ({
      value: agent.qualifiedName ?? agent.name,
      label: i18n.t(
        agent.roleClass === "planner" ? "swarm.tasks.plannerScope" : "swarm.tasks.supervisorScope",
        { name: agent.qualifiedName ?? agent.name },
      ),
    })),
  ];
}

export function scopedSwarmTasks(
  board: SwarmTaskBoard,
  scope: {
    projectWorkspaceIds: readonly string[];
    knownWorkspaceIds?: readonly string[];
    plannerName?: string;
    agentName?: string;
  },
): SwarmTask[] {
  const projectWorkspaces = new Set(scope.projectWorkspaceIds);
  const knownWorkspaces = new Set(scope.knownWorkspaceIds ?? scope.projectWorkspaceIds);
  const roots = [scope.plannerName, scope.agentName].filter((name): name is string =>
    Boolean(name),
  );
  const rootAgents = roots.map((name) => findSwarmTaskAgent(board.agents, name));
  if (rootAgents.some((agent) => !agent)) return [];
  return board.tasks
    .filter((task) => {
      // A manager's own known workspace wins before its ancestors' projects.
      const ownership = agentScope(board.agents, task.managerName, knownWorkspaces);
      return (
        ownership.workspaceId !== null &&
        projectWorkspaces.has(ownership.workspaceId) &&
        rootAgents.every(
          (root) =>
            root &&
            (ownership.agentIds.has(root.id) ||
              (root.roleClass === "worker" &&
                task.workerNames.some(
                  (name) => findSwarmTaskAgent(board.agents, name)?.id === root.id,
                ))),
        )
      );
    })
    .sort(
      (left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
    );
}

const DELIVERY = "delivery";

// The Task's result is its newest delivery. A delivery that a later one revises stays in the
// history, marked as revised.
export function swarmTaskResult(activities: readonly SwarmActivity[]) {
  const deliveries = activities.filter((activity) => activity.kind === DELIVERY);
  const revised = new Set(
    deliveries
      .map((activity) => activity.data.revises)
      .filter((id): id is string => typeof id === "string"),
  );
  return { latest: deliveries.at(-1) ?? null, revised };
}

// Human notes newer than the brief: instructions its owner has not yet written into it.
export function notesNotInBrief(
  task: { briefUpdatedAt?: string },
  activities: readonly SwarmActivity[],
) {
  const since = task.briefUpdatedAt;
  if (!since) return new Set<string>();
  return new Set(
    activities
      .filter((activity) => activity.actorKind === "human" && activity.createdAt > since)
      .map((activity) => activity.id),
  );
}

// A person's message to a seat copies the seat's manager by default, so the manager sees
// direction given to its report.
export function defaultSwarmCc(
  agents: readonly Pick<SwarmTaskAgent, "name" | "qualifiedName" | "reportsTo" | "retired">[],
  recipient: string,
): string[] {
  const seat = agents.find(
    (agent) => !agent.retired && (agent.qualifiedName ?? agent.name) === recipient,
  );
  if (!seat?.reportsTo) return [];
  const manager = agents.find(
    (agent) => !agent.retired && (agent.qualifiedName ?? agent.name) === seat.reportsTo,
  );
  return manager ? [seat.reportsTo] : [];
}

export function unansweredChoices(activities: readonly SwarmActivity[]) {
  const answered = new Set(
    activities
      .filter((activity) => activity.actorKind === "human" && activity.replyTo)
      .map((activity) => activity.replyTo),
  );
  return activities.filter((activity) => activityChoice(activity) && !answered.has(activity.id));
}

export interface HumanActivityInput {
  taskId: string;
  actorName: "human";
  kind: "human-note" | "human-response";
  body: string;
  replyTo: string | null;
  responseProfile: SwarmResponseProfile | null;
  data: { selectedOption?: string };
  cc: string[];
}

export function openSwarmReply(
  taskId: string,
  initialActivities: readonly SwarmActivity[],
  initialCc: readonly string[] = [],
) {
  let activities = initialActivities;
  // The Cc the composer offers until the person edits it; the owner can change under it.
  let defaultCc = [...initialCc];
  let ccEdited = false;
  let closed = false;
  let submissionError: (() => string) | null = null;
  const listeners = new Set<() => void>();
  let state = {
    body: "",
    replyTo: null as string | null,
    selectedOption: null as string | null,
    responseProfile: "decision" as SwarmResponseProfile,
    cc: [...initialCc],
    pending: false,
    error: null as string | null,
    notificationWarning: null as string | null,
    canSubmit: false,
  };
  function replyError(): string | null {
    const target = activities.find((activity) => activity.id === state.replyTo);
    if (state.replyTo && !target) return i18n.t("swarm.tasks.errors.replyUnavailable");
    const choice = target ? activityChoice(target) : null;
    const option = choice?.options.find((item) => item.id === state.selectedOption);
    if (
      state.selectedOption &&
      (!option || !unansweredChoices(activities).some((activity) => activity.id === state.replyTo))
    )
      return i18n.t("swarm.tasks.errors.choiceUnavailable");
    if (
      state.replyTo &&
      choice?.responseProfiles &&
      !choice.responseProfiles.includes(state.responseProfile)
    )
      return i18n.t("swarm.tasks.errors.profileChanged");
    return null;
  }
  function payload(): HumanActivityInput | null {
    if (replyError()) return null;
    const target = activities.find((activity) => activity.id === state.replyTo);
    const choice = target ? activityChoice(target) : null;
    const option = choice?.options.find((item) => item.id === state.selectedOption);
    const body = [option ? `Selected: ${option.label}` : "", state.body.trim()]
      .filter(Boolean)
      .join("\n");
    if (!body) return null;
    return {
      taskId,
      actorName: "human",
      kind: state.replyTo ? "human-response" : "human-note",
      body,
      replyTo: state.replyTo,
      responseProfile: state.responseProfile,
      data: option ? { selectedOption: option.id } : {},
      cc: state.cc,
    };
  }
  function publish(next: typeof state) {
    if (closed) return;
    state = next;
    state = {
      ...state,
      error: replyError() ?? submissionError?.() ?? null,
      canSubmit: !state.pending && payload() !== null,
    };
    for (const listener of listeners) listener();
  }
  return {
    getState: () => state,
    refreshTranslations() {
      publish(state);
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    close() {
      closed = true;
      listeners.clear();
    },
    applyActivities(next: readonly SwarmActivity[]) {
      if (closed || next === activities) return;
      activities = next;
      publish(state);
    },
    setBody(body: string) {
      if (!state.pending) {
        submissionError = null;
        publish({ ...state, body });
      }
    },
    replyTo(activityId: string, selectedOption: string | null = null) {
      if (state.pending) return;
      const target = activities.find((activity) => activity.id === activityId);
      if (!target) return;
      const profiles = activityChoice(target)?.responseProfiles;
      submissionError = null;
      publish({
        ...state,
        replyTo: activityId,
        selectedOption,
        responseProfile: profiles?.[0] ?? "decision",
        error: null,
      });
    },
    applyDefaultCc(next: readonly string[]) {
      if (closed) return;
      defaultCc = [...next];
      if (!ccEdited && !state.pending) publish({ ...state, cc: [...defaultCc] });
    },
    removeCc(name: string) {
      if (state.pending) return;
      ccEdited = true;
      publish({ ...state, cc: state.cc.filter((entry) => entry !== name) });
    },
    restoreCc() {
      if (state.pending) return;
      ccEdited = false;
      publish({ ...state, cc: [...defaultCc] });
    },
    setProfile(responseProfile: SwarmResponseProfile) {
      if (!state.pending) {
        submissionError = null;
        publish({ ...state, responseProfile });
      }
    },
    cancelReply() {
      if (!state.pending) {
        submissionError = null;
        publish({ ...state, replyTo: null, selectedOption: null });
      }
    },
    async submit(
      send: (input: HumanActivityInput) => Promise<{ notificationWarning?: string } | void>,
    ): Promise<boolean> {
      if (closed || state.pending) return false;
      const input = payload();
      if (!input) {
        submissionError = () => i18n.t("swarm.tasks.errors.bodyRequired");
        publish(state);
        return false;
      }
      submissionError = null;
      publish({ ...state, pending: true });
      try {
        const receipt = await send(input);
        ccEdited = false;
        publish({
          ...state,
          body: "",
          replyTo: null,
          selectedOption: null,
          cc: [...defaultCc],
          pending: false,
          error: null,
          notificationWarning: receipt?.notificationWarning ?? null,
        });
        return !closed;
      } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        submissionError = () => message;
        publish({
          ...state,
          pending: false,
        });
        return false;
      }
    },
  };
}

// Tasks state outlives responsive shell mounts; the backing tab owns disposal.
export function openSwarmTaskSurfaceState() {
  let closed = false;
  const details = new Map<
    string,
    {
      model: ReturnType<typeof openSwarmReply>;
      actor: string;
      referenceUnavailable: boolean;
      selection: { start: number; end: number } | null;
      restoreFocus: boolean;
    }
  >();
  return {
    isClosed: () => closed,
    view: {
      selectedTaskId: null as string | null,
      visitedTaskIds: [] as string[],
      scope: null as string | null,
      statuses: [] as string[],
      search: "",
    },
    detail(taskId: string, activities: readonly SwarmActivity[], cc: readonly string[] = []) {
      if (closed) throw new Error("Tasks tab state is closed");
      let detail = details.get(taskId);
      if (!detail) {
        detail = {
          model: openSwarmReply(taskId, activities, cc),
          actor: "",
          referenceUnavailable: false,
          selection: null,
          restoreFocus: false,
        };
        details.set(taskId, detail);
      }
      return detail;
    },
    close() {
      closed = true;
      for (const detail of details.values()) detail.model.close();
      details.clear();
    },
  };
}
export type SwarmTaskSurfaceState = ReturnType<typeof openSwarmTaskSurfaceState>;

// The To and Cc names of an Activity, or null when it reached no one.
export function swarmAudience(
  activity: Pick<SwarmActivity, "audience">,
): { to: string[]; cc: string[] } | null {
  if (!activity.audience?.length) return null;
  return {
    to: activity.audience.filter((entry) => entry.as === "to").map((entry) => entry.name),
    cc: activity.audience.filter((entry) => entry.as === "cc").map((entry) => entry.name),
  };
}

// The current board's two lanes: open Tasks in their status columns, and closed ones (done
// recently, or still waiting on a human choice), newest closure first.
export function partitionSwarmTasks(tasks: readonly SwarmTask[]): {
  open: SwarmTask[];
  closed: SwarmTask[];
} {
  return {
    open: tasks.filter((task) => !task.resolution),
    closed: tasks
      .filter((task) => task.resolution)
      .sort((left, right) => (right.resolvedAt ?? "").localeCompare(left.resolvedAt ?? "")),
  };
}

// How many choices on these Tasks wait for the human.
export function swarmAttentionTotal(tasks: readonly Pick<SwarmTask, "attention">[]): number {
  return tasks.reduce((total, task) => total + task.attention, 0);
}

export interface SeatQuestion {
  requestId: string;
  seatName: string;
  question: string;
  reference: Extract<SwarmTaskReference, { kind: "agent" }>;
}

// The first question a provider asks, for a one-line list. Questions put their text in
// input.questions[].question; other requests fall back to their title.
export function permissionQuestionText(request: AgentPermissionRequest): string {
  const questions = request.input?.questions;
  if (Array.isArray(questions)) {
    const first: unknown = questions[0];
    if (first && typeof first === "object" && "question" in first) {
      const text = (first as { question: unknown }).question;
      if (typeof text === "string" && text.trim()) return text.trim();
    }
  }
  return request.title?.trim() || request.name;
}

// Questions the seats' current occupants asked through their provider, such as Codex's
// request_user_input or Claude's AskUserQuestion. They wait on the person like a Swarm choice does,
// but live on the agent, so they're read from the agent and answered in its seat.
export function seatQuestions(
  seats: readonly SwarmTaskAgent[],
  pendingFor: (paseoAgentId: string) => readonly AgentPermissionRequest[] | undefined,
): SeatQuestion[] {
  return seats.flatMap((seat) => {
    if (seat.retired || !seat.paseoAgentId) return [];
    const reference = {
      kind: "agent" as const,
      paseoAgentId: seat.paseoAgentId,
      qualifiedName: seat.qualifiedName ?? seat.name,
      workspaceId: seat.workspaceId,
    };
    return (pendingFor(seat.paseoAgentId) ?? [])
      .filter((request) => request.kind === "question")
      .map((request) => ({
        requestId: request.id,
        seatName: reference.qualifiedName,
        question: permissionQuestionText(request),
        reference,
      }));
  });
}
