import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import AsyncStorage from "@react-native-async-storage/async-storage";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import ListTodo from "lucide-react-native/icons/list-todo";
import MessageSquare from "lucide-react-native/icons/message-square";
import Users from "lucide-react-native/icons/users";
import {
  useCallback,
  useMemo,
  useState,
  type MutableRefObject,
  type ReactNode,
  type Ref,
} from "react";
import { Pressable, ScrollView, Text, View, type GestureResponderEvent } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import type { GestureType } from "react-native-gesture-handler";
import { NestableScrollContainer } from "react-native-draggable-flatlist";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { useStoreWithEqualityFn } from "zustand/traditional";
import { useShallow } from "zustand/shallow";
import { z } from "zod";
import { AGENT_LIFECYCLE_STATUSES } from "@getpaseo/protocol/agent-lifecycle";
import { AgentStatusDot } from "@/components/agent-status-dot";
import { StatusRing } from "@/components/status-ring";
import { Button } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/segmented-control";
import { usePluginInstallations } from "@/plugins/registry";
import { useHosts } from "@/runtime/host-runtime";
import type { InstalledPlugin } from "@/plugins/types";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";
import type { Theme } from "@/styles/theme";
import { HoverCard, HoverCardContent, HoverCardTrigger } from "@/components/ui/hover-card";
import { isNative, isWeb } from "@/constants/platform";
import { useIsCompactFormFactor } from "@/constants/layout";
import { useViewportSnapshot } from "@/shell-layout/viewport-context";
import { openSwarmSeat, openSwarmTasks } from "./navigation";
import { SwarmMessageSeatSheet } from "./message-seat-sheet";
import { plannerRowIdentities, type PlannerRowIdentity } from "./swarm-labels";
import { useSwarmRoster, type RosterSeat } from "./roster";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useMenuContext } from "@/components/ui/menu/menu-context";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuHint,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { PressHighlight } from "@/components/ui/press-highlight";
import { getSidebarRowBackdrop } from "@/components/sidebar/sidebar-row-backdrop";
import { ProjectLeadingVisual } from "@/components/sidebar/project-leading-visual";
import { useActiveWorkspaceSelection } from "@/stores/navigation-active-workspace-store";
import {
  selectAgentTurnPresentation,
  useSessionStore,
  type Agent as SessionAgent,
} from "@/stores/session-store";
import { getStatusBucketLabel } from "@/hooks/sidebar-status-view-model";
import { deriveSidebarStateBucket, type SidebarStateBucket } from "@/utils/sidebar-agent-state";
import { useCreateFlowStore } from "@/stores/create-flow-store";
import {
  applyStoredOrdering,
  areSidebarWorkspaceSessionsEqual,
  selectSidebarWorkspaceSessions,
  type SidebarWorkspaceEntry,
} from "@/hooks/sidebar-workspaces-view-model";
import { deriveEffectiveWorkspaceStatus } from "@/workspace-status";
import { WorkspaceStatusIndicator } from "@/components/sidebar/sidebar-workspace-row-content";
import {
  SidebarWorkspaceRow,
  SidebarWorkspaceSwitchProvider,
  useSidebarWorkspaceEntry,
  type SidebarRowPlacement,
  type SidebarWorkspaceRowStandIn,
} from "@/components/sidebar/workspaces";
import type { ToggleSidebarWorkspacePin } from "@/hooks/use-sidebar-workspace-pin";
import { resolveWorkspaceMapKeyByIdentity } from "@/utils/workspace-identity";
import { DraggableList, type DraggableRenderItemInfo } from "@/components/draggable-list";
import type { DraggableListDragHandleProps } from "@/components/draggable-list.types";
import { useLongPressDragInteraction } from "@/components/sidebar/use-long-press-drag-interaction";
import { useSidebarOrderStore } from "@/stores/sidebar-order-store";
import { hasVisibleOrderChanged, mergeWithRemainder } from "@/utils/sidebar-reorder";

// Follows the Classical sidebar's project/workspace rows; Swarm changes only the semantic slots.

const preferenceSchema = z.object({ mode: z.enum(["classical", "swarm"]) });
type Mode = z.infer<typeof preferenceSchema>["mode"];
export const useSwarmSidebar = create<{ mode: Mode; setMode: (mode: Mode) => void }>()(
  persist((set) => ({ mode: "classical", setMode: (mode) => set({ mode }) }), {
    name: "swarm-sidebar",
    storage: createValidatedPersistStorage(AsyncStorage, preferenceSchema),
    partialize: ({ mode }) => ({ mode }),
  }),
);

type Agent = RosterSeat;
type WorkspaceState = Pick<
  SidebarWorkspaceEntry,
  "statusBucket" | "workspaceKind" | "workspaceKey"
>;
interface SwarmSidebarGestureProps {
  parentGestureRef?: MutableRefObject<GestureType | undefined>;
  dragGestureHostActive?: boolean;
}
interface SwarmRowDragProps {
  drag: () => void;
  isDragging: boolean;
  dragHandleProps?: DraggableListDragHandleProps;
}
const EMPTY_ORDER: string[] = [];
const EMPTY_AGENTS: Agent[] = [];
const agentKeyExtractor = (agent: Agent) => agent.id;
const modes: Array<{ value: Mode; label: string; testID: string }> = [
  { value: "classical", label: "swarm.sidebar.classical", testID: "swarm-sidebar-classical" },
  { value: "swarm", label: "swarm.sidebar.swarm", testID: "swarm-sidebar-swarm" },
];
const ThemedUsers = withUnistyles(Users);
const ThemedListTodo = withUnistyles(ListTodo);
const ThemedMessageSquare = withUnistyles(MessageSquare);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedChevronRight = withUnistyles(ChevronRight);
const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });
const rosterMenuItemData = { menuItem: "true", menuDisabled: "false" } as const;

function useOrderedSwarmAgents(agents: Agent[], scope: string) {
  const order = useSidebarOrderStore(
    (state) => state.workspaceOrderByProject[scope] ?? EMPTY_ORDER,
  );
  const getOrder = useSidebarOrderStore((state) => state.getWorkspaceOrder);
  const setOrder = useSidebarOrderStore((state) => state.setWorkspaceOrder);
  const orderedAgents = useMemo(
    () => applyStoredOrdering({ items: agents, storedOrder: order, getKey: agentKeyExtractor }),
    [agents, order],
  );
  const onDragEnd = useCallback(
    (reordered: Agent[]) => {
      const currentOrder = getOrder(scope);
      const reorderedVisibleKeys = reordered.map(agentKeyExtractor);
      if (!hasVisibleOrderChanged({ currentOrder, reorderedVisibleKeys })) return;
      setOrder(scope, mergeWithRemainder({ currentOrder, reorderedVisibleKeys }));
    },
    [getOrder, scope, setOrder],
  );
  return { orderedAgents, onDragEnd };
}

function PlannerGroup({
  planner,
  identity,
  agents,
  serverId,
  selectedAgent,
  workspaceStates,
  drag,
  isDragging,
  dragHandleProps,
  parentGestureRef,
  dragGestureHostActive,
  onOpenTasks,
  onMessage,
}: SwarmSidebarGestureProps &
  SwarmRowDragProps & {
    planner: Agent;
    identity?: PlannerRowIdentity;
    agents: Agent[];
    serverId: string;
    selectedAgent?: Agent;
    workspaceStates: ReadonlyMap<string, WorkspaceState>;
    onOpenTasks: (agent: Agent, planner: Agent) => void;
    onMessage: (agent: Agent) => void;
  }) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const [expanded, setExpanded] = useState(true);
  const toggleExpanded = useCallback(() => setExpanded((value) => !value), []);
  // A row opens its seat whatever the occupant state; a seat with no agent yet starts one from
  // its first message there.
  const openAgent = useCallback(
    (agent: Agent) =>
      openSwarmSeat({
        serverId,
        seatId: agent.id,
        workspaceId: agent.workspaceId,
        host: agent.host,
        isCompact,
      }),
    [isCompact, serverId],
  );
  const supervisors = useMemo(
    () =>
      agents.filter(
        (agent) =>
          agent.roleClass === "supervisor" &&
          agent.reportsTo === (planner.qualifiedName ?? planner.name),
      ),
    [agents, planner.qualifiedName, planner.name],
  );
  const { orderedAgents: orderedSupervisors, onDragEnd } = useOrderedSwarmAgents(
    supervisors,
    `swarm:supervisors:${serverId}:${planner.id}`,
  );
  const isSelected = useCallback((agent: Agent) => selectedAgent?.id === agent.id, [selectedAgent]);
  const openPlanner = useCallback(() => openAgent(planner), [openAgent, planner]);
  const openPlannerTasks = useCallback(() => onOpenTasks(planner, planner), [onOpenTasks, planner]);
  const openAgentTasks = useCallback(
    (agent: Agent) => onOpenTasks(agent, planner),
    [onOpenTasks, planner],
  );
  const messagePlanner = useCallback(() => onMessage(planner), [onMessage, planner]);
  const renderSupervisor = useCallback(
    ({
      item: agent,
      drag: supervisorDrag,
      isActive,
      dragHandleProps: supervisorDragHandleProps,
    }: DraggableRenderItemInfo<Agent>) => (
      <AgentRow
        serverId={serverId}
        agent={agent}
        selected={isSelected(agent)}
        workspaceKey={workspaceStates.get(agent.id)?.workspaceKey}
        workspaceState={workspaceStates.get(agent.id)}
        members={agents.filter(
          (member) => member.reportsTo === (agent.qualifiedName ?? agent.name),
        )}
        onOpen={openAgent}
        onOpenTasks={openAgentTasks}
        onMessage={onMessage}
        drag={supervisorDrag}
        isDragging={isActive}
        dragHandleProps={supervisorDragHandleProps}
      />
    ),
    [serverId, agents, isSelected, openAgent, openAgentTasks, onMessage, workspaceStates],
  );
  const supervisorExtraData = useMemo(
    () => ({ selectedAgent, workspaceStates, agents, openAgent, openAgentTasks, onMessage }),
    [selectedAgent, workspaceStates, agents, openAgent, openAgentTasks, onMessage],
  );
  return (
    <View>
      <PlannerRow
        planner={planner}
        identity={identity}
        selected={isSelected(planner)}
        expanded={expanded}
        onToggle={toggleExpanded}
        onOpen={openPlanner}
        onOpenTasks={openPlannerTasks}
        onMessage={messagePlanner}
        drag={drag}
        isDragging={isDragging}
        dragHandleProps={dragHandleProps}
      />
      {expanded ? (
        <View style={styles.members}>
          <DraggableList
            testID={`swarm-supervisor-list-${serverId}-${planner.id}`}
            data={orderedSupervisors}
            keyExtractor={agentKeyExtractor}
            renderItem={renderSupervisor}
            onDragEnd={onDragEnd}
            extraData={supervisorExtraData}
            scrollEnabled={false}
            useDragHandle
            nestable={isNative}
            simultaneousGestureRef={parentGestureRef}
            gestureHostPresented={dragGestureHostActive}
            containerStyle={styles.members}
          />
          {supervisors.length === 0 ? (
            <View style={styles.workspaceRow}>
              <View style={styles.workspaceRowMain}>
                <View style={styles.supervisorStatusSlot} />
                <Text style={styles.workspaceTitle}>{t("swarm.sidebar.noSupervisors")}</Text>
              </View>
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

function PlannerRow({
  planner,
  identity,
  selected,
  expanded,
  onToggle,
  onOpen,
  onOpenTasks,
  onMessage,
  drag,
  isDragging,
  dragHandleProps,
}: SwarmRowDragProps & {
  planner: Agent;
  identity?: PlannerRowIdentity;
  selected: boolean;
  expanded: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onOpenTasks: () => void;
  onMessage: () => void;
}) {
  const { t } = useTranslation();
  const selectionAccessibilityState = useMemo(() => ({ selected }), [selected]);
  const expansionAccessibilityState = useMemo(() => ({ expanded }), [expanded]);
  const [hovered, setHovered] = useState(false);
  const [isHighlighted, setIsHighlighted] = useState(false);
  const [focused, setFocused] = useState(false);
  const interaction = useLongPressDragInteraction({ drag, menuController: null });
  const {
    role: _dragRole,
    tabIndex: _dragTabIndex,
    "aria-roledescription": _dragRoleDescription,
    ...dragAttributes
  } = dragHandleProps?.attributes ?? {};
  const handleMouseEnter = useCallback(() => setHovered(true), []);
  const handleMouseLeave = useCallback(() => setHovered(false), []);
  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);
  const handlePress = useCallback(() => {
    if (interaction.didLongPressRef.current) {
      interaction.didLongPressRef.current = false;
      return;
    }
    onOpen();
  }, [interaction.didLongPressRef, onOpen]);
  const handleTogglePress = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      onToggle();
    },
    [onToggle],
  );
  const handleControlPressStart = useCallback((event: { stopPropagation(): void }) => {
    event.stopPropagation();
  }, []);
  const handleMessage = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      onMessage();
    },
    [onMessage],
  );
  const handleOpenTasks = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      onOpenTasks();
    },
    [onOpenTasks],
  );
  return (
    <View
      collapsable={false}
      {...(isWeb ? { onMouseEnter: handleMouseEnter, onMouseLeave: handleMouseLeave } : {})}
      style={[
        styles.projectRow,
        (hovered || focused) && styles.projectRowHovered,
        selected && styles.projectRowSelected,
        isDragging && styles.projectRowPressed,
      ]}
    >
      <View
        {...dragAttributes}
        {...dragHandleProps?.listeners}
        ref={dragHandleProps?.setActivatorNodeRef as unknown as Ref<View>}
        style={styles.rowSelectionTarget}
      >
        {/* The row's full swarm identity shows on hover; the label carries only what tells
            displayed rows apart. */}
        <Tooltip delayDuration={500} enabledOnDesktop={Boolean(identity)}>
          <TooltipTrigger asChild onFocus={handleFocus} onBlur={handleBlur} onPress={handlePress}>
            <PressHighlight
              accessibilityRole="button"
              accessibilityLabel={identity ? `${planner.name}, ${identity.identity}` : planner.name}
              accessibilityState={selectionAccessibilityState}
              aria-selected={selected}
              testID={`swarm-planner-row-${planner.id}`}
              style={styles.rowSelectionTarget}
              highlightStyle={styles.projectRowPressed}
              onHighlightChange={setIsHighlighted}
              onPressIn={interaction.handlePressIn}
              onTouchMove={interaction.handleTouchMove}
              onPressOut={interaction.handlePressOut}
            />
          </TooltipTrigger>
          <TooltipContent side="right" align="center" offset={8}>
            <Text style={styles.tooltipText}>{identity?.identity}</Text>
          </TooltipContent>
        </Tooltip>
      </View>
      <View style={styles.projectRowLeft} pointerEvents="none">
        <ProjectLeadingVisual
          displayName={planner.name}
          iconDataUri={null}
          statusBucket={null}
          projectViewKey={`swarm:${planner.id}`}
          backdrop={getSidebarRowBackdrop({
            isHovered: hovered || focused,
            isHighlighted,
            isDragging,
            selected,
          })}
        />
        <Text style={styles.projectTitle} numberOfLines={1}>
          {planner.name}
        </Text>
        {identity?.label ? (
          <Text style={styles.swarmLabel} numberOfLines={1}>
            {identity.label}
          </Text>
        ) : null}
      </View>
      <View style={styles.projectTrailingActions} pointerEvents="box-none">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t(expanded ? "swarm.sidebar.collapse" : "swarm.sidebar.expand", {
            name: planner.name,
          })}
          accessibilityState={expansionAccessibilityState}
          aria-expanded={expanded}
          testID={`swarm-planner-toggle-${planner.id}`}
          onTouchStart={handleControlPressStart}
          onPointerDown={handleControlPressStart}
          onPress={handleTogglePress}
          style={styles.projectIconActionButton}
        >
          {expanded ? (
            <ThemedChevronDown size={14} uniProps={mutedColorMapping} />
          ) : (
            <ThemedChevronRight size={14} uniProps={mutedColorMapping} />
          )}
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("swarm.message.title", { name: planner.name })}
          testID={`swarm-planner-message-${planner.id}`}
          onTouchStart={handleControlPressStart}
          onPointerDown={handleControlPressStart}
          onPress={handleMessage}
          style={styles.projectIconActionButton}
        >
          <ThemedMessageSquare size={14} uniProps={mutedColorMapping} />
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("swarm.sidebar.openTasks", { name: planner.name })}
          testID={`swarm-planner-tasks-${planner.id}`}
          onTouchStart={handleControlPressStart}
          onPointerDown={handleControlPressStart}
          onPress={handleOpenTasks}
          style={styles.projectIconActionButton}
        >
          <ThemedListTodo size={14} uniProps={mutedColorMapping} />
        </Pressable>
      </View>
    </View>
  );
}

// A supervisor's seat, drawn with the row of the workspace it works in, so it has that row's status,
// branch, pull request, diff, and menu. Until that workspace is in the sidebar's list (still loading,
// or left out by a filter) it gets the roster's own row.
function AgentRow(
  props: SwarmRowDragProps & {
    serverId: string;
    agent: Agent;
    members: Agent[];
    selected: boolean;
    workspaceKey?: string;
    workspaceState?: WorkspaceState;
    onOpen: (agent: Agent) => void;
    onOpenTasks: (agent: Agent) => void;
    onMessage: (agent: Agent) => void;
  },
) {
  const { workspaceKey, ...rowProps } = props;
  const entry = useSidebarWorkspaceEntry(workspaceKey ?? "");
  if (!workspaceKey || !entry) return <RosterAgentRow {...rowProps} />;
  return <SupervisorWorkspaceRow {...rowProps} workspaceKey={workspaceKey} />;
}

const NO_PIN: ToggleSidebarWorkspacePin = () => {};

function SupervisorWorkspaceRow({
  serverId,
  agent,
  members,
  workspaceKey,
  onOpen,
  onOpenTasks,
  onMessage,
  drag,
  isDragging,
  dragHandleProps,
}: SwarmRowDragProps & {
  serverId: string;
  agent: Agent;
  members: Agent[];
  workspaceKey: string;
  onOpen: (agent: Agent) => void;
  onOpenTasks: (agent: Agent) => void;
  onMessage: (agent: Agent) => void;
}) {
  const { t } = useTranslation();
  const row = useMemo<SidebarRowPlacement>(
    () => ({ key: workspaceKey, project: null, hostBadge: null, canPin: false }),
    [workspaceKey],
  );
  const handleOpen = useCallback(() => onOpen(agent), [agent, onOpen]);
  const handleTasks = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      onOpenTasks(agent);
    },
    [agent, onOpenTasks],
  );
  const handleMessage = useCallback(() => onMessage(agent), [agent, onMessage]);
  const standIn = useMemo<SidebarWorkspaceRowStandIn>(
    () => ({
      title: agent.name,
      onOpen: handleOpen,
      testID: `swarm-agent-row-${agent.id}`,
      accessory: (
        <View style={styles.standInActions}>
          {/* Inside the row's own button on web, so no nested button role there, as with the
              row's kebab. */}
          <Pressable
            accessibilityRole={isWeb ? undefined : "button"}
            accessibilityLabel={t("swarm.sidebar.openTasks", { name: agent.name })}
            testID={`swarm-agent-tasks-${agent.id}`}
            onPress={handleTasks}
            style={styles.standInActionButton}
          >
            <ThemedListTodo size={14} uniProps={mutedColorMapping} />
          </Pressable>
          <RosterHoverCard
            serverId={serverId}
            agent={agent}
            members={members}
            onOpen={onOpen}
            onOpenTasks={onOpenTasks}
            onMessage={handleMessage}
            compactTrigger
          />
        </View>
      ),
    }),
    [agent, handleMessage, handleOpen, handleTasks, members, onOpen, onOpenTasks, serverId, t],
  );
  return (
    <SidebarWorkspaceRow
      row={row}
      standIn={standIn}
      onToggleWorkspacePin={NO_PIN}
      drag={drag}
      isDragging={isDragging}
      dragHandleProps={dragHandleProps}
    />
  );
}

function RosterAgentRow({
  serverId,
  agent,
  members,
  selected,
  workspaceState,
  onOpen,
  onOpenTasks,
  onMessage,
  drag,
  isDragging,
  dragHandleProps,
}: SwarmRowDragProps & {
  serverId: string;
  agent: Agent;
  members: Agent[];
  selected: boolean;
  workspaceState?: WorkspaceState;
  onOpen: (agent: Agent) => void;
  onOpenTasks: (agent: Agent) => void;
  onMessage: (agent: Agent) => void;
}) {
  const { t } = useTranslation();
  const selectionAccessibilityState = useMemo(() => ({ selected }), [selected]);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const interaction = useLongPressDragInteraction({ drag, menuController: null });
  const {
    role: _dragRole,
    tabIndex: _dragTabIndex,
    "aria-roledescription": _dragRoleDescription,
    ...dragAttributes
  } = dragHandleProps?.attributes ?? {};
  const handleMouseEnter = useCallback(() => setHovered(true), []);
  const handleMouseLeave = useCallback(() => setHovered(false), []);
  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);
  const handlePress = useCallback(() => {
    if (interaction.didLongPressRef.current) {
      interaction.didLongPressRef.current = false;
      return;
    }
    onOpen(agent);
  }, [agent, interaction.didLongPressRef, onOpen]);
  const handleTasks = useCallback(
    (event: GestureResponderEvent) => {
      event.stopPropagation();
      onOpenTasks(agent);
    },
    [agent, onOpenTasks],
  );
  const handleMessage = useCallback(() => onMessage(agent), [agent, onMessage]);
  return (
    <View
      collapsable={false}
      {...(isWeb ? { onMouseEnter: handleMouseEnter, onMouseLeave: handleMouseLeave } : {})}
      style={[
        styles.workspaceRow,
        (hovered || focused) && styles.workspaceRowHovered,
        selected && styles.workspaceRowSelected,
        isDragging && styles.workspaceRowPressed,
      ]}
    >
      <View
        {...dragAttributes}
        {...dragHandleProps?.listeners}
        ref={dragHandleProps?.setActivatorNodeRef as unknown as Ref<View>}
        style={styles.rowSelectionTarget}
      >
        <PressHighlight
          accessibilityRole="button"
          accessibilityLabel={agent.name}
          accessibilityState={selectionAccessibilityState}
          aria-selected={selected}
          testID={`swarm-agent-row-${agent.id}`}
          style={styles.rowSelectionTarget}
          highlightStyle={styles.workspaceRowPressed}
          onPressIn={interaction.handlePressIn}
          onTouchMove={interaction.handleTouchMove}
          onPressOut={interaction.handlePressOut}
          onFocus={handleFocus}
          onBlur={handleBlur}
          onPress={handlePress}
        />
      </View>
      <View style={styles.workspaceRowMain} pointerEvents="none">
        <WorkspaceStatusIndicator
          bucket={workspaceState?.statusBucket ?? "done"}
          workspaceKind={workspaceState?.workspaceKind ?? "checkout"}
          loading={Boolean(agent.workspaceId && !workspaceState)}
        />
        <Text style={styles.workspaceTitle} numberOfLines={1}>
          {agent.name}
        </Text>
      </View>
      <View style={styles.projectTrailingActions} pointerEvents="box-none">
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("swarm.sidebar.openTasks", { name: agent.name })}
          testID={`swarm-agent-tasks-${agent.id}`}
          onPress={handleTasks}
          style={styles.projectIconActionButton}
        >
          <ThemedListTodo size={14} uniProps={mutedColorMapping} />
        </Pressable>
        <RosterHoverCard
          serverId={serverId}
          agent={agent}
          members={members}
          onOpen={onOpen}
          onOpenTasks={onOpenTasks}
          onMessage={handleMessage}
        />
      </View>
    </View>
  );
}

function RosterHoverCard({
  serverId,
  agent,
  members,
  onOpen,
  onOpenTasks,
  onMessage,
  compactTrigger = false,
}: {
  serverId: string;
  agent: Agent;
  members: Agent[];
  onOpen: (agent: Agent) => void;
  onOpenTasks: (agent: Agent) => void;
  onMessage: () => void;
  /** Fits the trigger to a title line, as in the workspace row. */
  compactTrigger?: boolean;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const viewport = useViewportSnapshot();
  if (isCompact || !isWeb)
    return (
      <DropdownMenu compactMode="sheet">
        <DropdownMenuTrigger
          accessibilityLabel={t("swarm.sidebar.openTeam", { name: agent.name })}
          style={[
            styles.teamTrigger,
            compactTrigger && styles.standInActionButton,
            isCompact && styles.teamTriggerCompact,
          ]}
        >
          <ThemedUsers size={14} uniProps={mutedColorMapping} />
        </DropdownMenuTrigger>
        <DropdownMenuContent sheetTitle={t("swarm.sidebar.agentTeam")}>
          {[agent, ...members].map((member) => (
            <RosterMenuEntry
              key={member.id}
              serverId={serverId}
              agent={member}
              onOpen={onOpen}
              onOpenTasks={onOpenTasks}
            />
          ))}
          {members.length === 0 ? (
            <DropdownMenuHint>{t("swarm.sidebar.noWorkers")}</DropdownMenuHint>
          ) : null}
          <DropdownMenuItem onSelect={onMessage}>
            {t("swarm.message.title", { name: agent.name })}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    );
  return (
    <HoverCard>
      <HoverCardTrigger
        // Inside a workspace row's button the trigger can't be a button of its own.
        focusable={!compactTrigger}
        accessibilityLabel={t("swarm.sidebar.openTeam", { name: agent.name })}
      >
        <View style={[styles.teamTrigger, compactTrigger && styles.standInActionButton]}>
          <ThemedUsers size={14} uniProps={mutedColorMapping} />
        </View>
      </HoverCardTrigger>
      <HoverCardContent
        placement="right"
        role="menu"
        style={[
          styles.rosterCard,
          {
            maxWidth: Math.max(0, viewport.width - 16),
            maxHeight: Math.max(0, viewport.height - 16),
          },
        ]}
      >
        <ScrollView style={styles.rosterScroll}>
          <Text style={styles.rosterTitle}>{t("swarm.sidebar.agentTeam")}</Text>
          <RosterEntry
            serverId={serverId}
            agent={agent}
            onOpen={onOpen}
            onOpenTasks={onOpenTasks}
          />
          {members.map((member) => (
            <RosterEntry
              key={member.id}
              serverId={serverId}
              agent={member}
              onOpen={onOpen}
              onOpenTasks={onOpenTasks}
            />
          ))}
          {members.length === 0 ? (
            <Text style={styles.hint}>{t("swarm.sidebar.noWorkers")}</Text>
          ) : null}
          <Pressable
            accessibilityRole="menuitem"
            accessibilityLabel={t("swarm.message.title", { name: agent.name })}
            onPress={onMessage}
            style={styles.rosterAction}
          >
            <ThemedMessageSquare size={14} uniProps={mutedColorMapping} />
            <Text style={styles.rosterActionText}>
              {t("swarm.message.title", { name: agent.name })}
            </Text>
          </Pressable>
        </ScrollView>
      </HoverCardContent>
    </HoverCard>
  );
}

function useRosterStatus(serverId: string, agentId: string | null) {
  const { t } = useTranslation();
  const state = useSessionStore(
    useShallow((store) => {
      if (!agentId) return null;
      const session = store.sessions[serverId];
      const agent = session?.agents.get(agentId) ?? session?.agentDetails.get(agentId) ?? null;
      if (!agent) return null;
      return {
        agent,
        isTurnActive: selectAgentTurnPresentation(session, agentId).isActive,
      };
    }),
  );
  const runtimeAgent = state?.agent ?? null;
  if (!runtimeAgent || !AGENT_LIFECYCLE_STATUSES.some((status) => status === runtimeAgent.status)) {
    return { runtimeAgent: null, statusLabel: null, bucket: null };
  }
  // The same state and wording as the seat's tab and the Classical sidebar's status groups.
  const bucket = deriveSidebarStateBucket({
    status: state?.isTurnActive ? "running" : runtimeAgent.status,
    requiresAttention: runtimeAgent.requiresAttention,
    attentionReason: runtimeAgent.attentionReason,
    pendingPermissionCount: runtimeAgent.pendingPermissions.length,
  });
  return { runtimeAgent, statusLabel: getStatusBucketLabel(bucket, t), bucket };
}

// The roster names what the seat's next message does in a few words. The full reason, which
// quotes providers, modes and prompt errors, is on the seat's tab.
function pendingSeatLabel(t: TFunction, pending: RosterSeat["pending"]): string | null {
  switch (pending?.kind) {
    case "adjust":
    case "revive":
    case "replace":
    case "refresh":
      return t(`swarm.sidebar.pendingSeat.${pending.kind}`);
    default:
      // "start" repeats "Not started"; a kind from a newer plugin has no wording here.
      return null;
  }
}

function RosterStatusMarker({
  agent,
  bucket,
}: {
  agent: SessionAgent | null;
  bucket: SidebarStateBucket | null;
}) {
  let marker: ReactNode;
  if (!agent) {
    marker = <ThemedUsers size={14} uniProps={mutedColorMapping} />;
  } else if (bucket === "running") {
    marker = <StatusRing />;
  } else {
    marker = (
      <AgentStatusDot
        status={agent.status}
        requiresAttention={agent.requiresAttention}
        attentionReason={agent.attentionReason}
        pendingPermissionCount={agent.pendingPermissions.length}
        showInactive
      />
    );
  }
  return (
    <View
      style={styles.rosterStatusSlot}
      pointerEvents="none"
      accessible={false}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      aria-hidden
    >
      {marker}
    </View>
  );
}

function RosterEntry({
  serverId,
  agent,
  onOpen,
  onOpenTasks,
}: {
  serverId: string;
  agent: Agent;
  onOpen: (agent: Agent) => void;
  onOpenTasks: (agent: Agent) => void;
}) {
  const { t } = useTranslation();
  const isCompact = useIsCompactFormFactor();
  const { runtimeAgent, statusLabel, bucket } = useRosterStatus(
    agent.host ?? serverId,
    agent.paseoAgentId,
  );
  const metadata = [
    t(`swarm.roles.${agent.roleClass}`),
    agent.paseoAgentId ? statusLabel : t("swarm.sidebar.notStarted"),
    pendingSeatLabel(t, agent.pending),
  ]
    .filter(Boolean)
    .join(", ");
  const handlePress = useCallback(() => onOpen(agent), [agent, onOpen]);
  const handleTasks = useCallback(() => onOpenTasks(agent), [agent, onOpenTasks]);
  return (
    <View style={styles.rosterEntry}>
      <Pressable
        style={[styles.rosterEntryMain, isCompact && styles.rosterEntryMainCompact]}
        onPress={handlePress}
        accessibilityRole="menuitem"
        accessibilityLabel={`${agent.name}, ${metadata}`}
        testID={`swarm-roster-agent-${agent.id}`}
        dataSet={rosterMenuItemData}
      >
        <RosterStatusMarker agent={runtimeAgent} bucket={bucket} />
        <View style={styles.rosterEntryText}>
          <Text style={styles.rosterName} numberOfLines={2}>
            {agent.name}
          </Text>
          <Text style={styles.rosterMeta}>{metadata}</Text>
        </View>
      </Pressable>
      <Button
        variant="ghost"
        size={isCompact ? "md" : "sm"}
        style={styles.rosterTasks}
        onPress={handleTasks}
        accessibilityRole="menuitem"
        accessibilityLabel={t("swarm.sidebar.openTasks", { name: agent.name })}
        testID={`swarm-roster-tasks-${agent.id}`}
        dataSet={rosterMenuItemData}
      >
        {t("swarm.tasks.title")}
      </Button>
    </View>
  );
}

function RosterMenuEntry({
  serverId,
  agent,
  onOpen,
  onOpenTasks,
}: {
  serverId: string;
  agent: Agent;
  onOpen: (agent: Agent) => void;
  onOpenTasks: (agent: Agent) => void;
}) {
  const { selectItem } = useMenuContext("RosterMenuEntry");
  const open = useCallback(
    (member: Agent) => selectItem(() => onOpen(member), true),
    [onOpen, selectItem],
  );
  const tasks = useCallback(
    (member: Agent) => selectItem(() => onOpenTasks(member), true),
    [onOpenTasks, selectItem],
  );
  return <RosterEntry serverId={serverId} agent={agent} onOpen={open} onOpenTasks={tasks} />;
}

function HostRoster({
  plugin,
  showHost,
  parentGestureRef,
  dragGestureHostActive,
}: SwarmSidebarGestureProps & {
  plugin: InstalledPlugin;
  /** With several Swarm hosts, each roster names its host so an empty one reads as that host's. */
  showHost: boolean;
}) {
  const { t } = useTranslation();
  const hostLabel = useHosts().find((host) => host.serverId === plugin.serverId)?.label;
  const selection = useActiveWorkspaceSelection();
  const isCompact = useIsCompactFormFactor();
  // Subscribe once per host to the same workspace/activity indexes used by Classical.
  // The roster identifies the workspace; it is not the source of its runtime status.
  const sessions = useStoreWithEqualityFn(
    useSessionStore,
    (state) => selectSidebarWorkspaceSessions(state.sessions, [plugin.serverId]),
    areSidebarWorkspaceSessionsEqual,
  );
  const pendingCreateAttempts = useCreateFlowStore((state) => state.pendingByDraftId);
  const query = useSwarmRoster(plugin);
  const workspaceStates = useMemo(() => {
    const states = new Map<string, WorkspaceState>();
    const session = sessions[0];
    if (!session) return states;
    for (const agent of query.data?.agents ?? []) {
      if (agent.roleClass !== "supervisor" || agent.retired) continue;
      const key = resolveWorkspaceMapKeyByIdentity({
        workspaces: session.workspaces,
        workspaceId: agent.workspaceId,
      });
      const workspace = key ? session.workspaces.get(key) : undefined;
      if (!workspace) continue;
      states.set(agent.id, {
        workspaceKey: `${plugin.serverId}:${workspace.id}`,
        statusBucket: deriveEffectiveWorkspaceStatus({
          serverId: plugin.serverId,
          workspace,
          workspaceAgentActivity: session.workspaceAgentActivity,
          pendingCreateAttempts,
        }).status,
        workspaceKind: workspace.workspaceKind,
      });
    }
    return states;
  }, [pendingCreateAttempts, plugin.serverId, query.data, sessions]);
  const { refetch } = query;
  const retry = useCallback(() => void refetch(), [refetch]);
  const [messageTarget, setMessageTarget] = useState<Agent | null>(null);
  const closeMessage = useCallback(() => setMessageTarget(null), []);
  const openTasks = useCallback(
    (agent: Agent, planner: Agent) => {
      const workspaceId = agent.workspaceId ?? planner.workspaceId;
      if (!workspaceId) return;
      openSwarmTasks({
        serverId: plugin.serverId,
        workspaceId,
        plannerName: planner.qualifiedName ?? planner.name,
        agentName: agent.roleClass === "planner" ? undefined : (agent.qualifiedName ?? agent.name),
        host: agent.roleClass === "planner" ? "main" : "explorer",
        isCompact,
      });
    },
    [isCompact, plugin.serverId],
  );
  const agents = useMemo(
    () => query.data?.agents.filter((agent) => !agent.retired) ?? EMPTY_AGENTS,
    [query.data],
  );
  const selectedAgent =
    selection?.serverId === plugin.serverId
      ? agents.find((agent) => agent.workspaceId === selection.workspaceId)
      : undefined;
  const planners = useMemo(() => agents.filter((agent) => agent.roleClass === "planner"), [agents]);
  // Planner names are unique only within a swarm; the rows on show decide what tells them apart.
  const identities = useMemo(() => {
    const workspaces = [...(sessions[0]?.workspaces.values() ?? [])];
    return plannerRowIdentities(planners, query.data?.swarms ?? [], (projectId) => {
      const project = workspaces.find((workspace) => workspace.projectId === projectId);
      return project?.projectCustomName || project?.projectDisplayName || undefined;
    });
  }, [planners, query.data, sessions]);
  const { orderedAgents: orderedPlanners, onDragEnd } = useOrderedSwarmAgents(
    planners,
    `swarm:planners:${plugin.serverId}`,
  );
  const renderPlanner = useCallback(
    ({ item: planner, drag, isActive, dragHandleProps }: DraggableRenderItemInfo<Agent>) => (
      <PlannerGroup
        planner={planner}
        identity={identities.get(planner.id)}
        agents={agents.filter((agent) => agent.swarmId === planner.swarmId)}
        serverId={plugin.serverId}
        selectedAgent={selectedAgent}
        workspaceStates={workspaceStates}
        onOpenTasks={openTasks}
        onMessage={setMessageTarget}
        drag={drag}
        isDragging={isActive}
        dragHandleProps={dragHandleProps}
        parentGestureRef={parentGestureRef}
        dragGestureHostActive={dragGestureHostActive}
      />
    ),
    [
      agents,
      identities,
      plugin.serverId,
      selectedAgent,
      workspaceStates,
      openTasks,
      parentGestureRef,
      dragGestureHostActive,
    ],
  );
  const plannerExtraData = useMemo(
    () => ({
      agents,
      identities,
      selectedAgent,
      workspaceStates,
      openTasks,
      parentGestureRef,
      dragGestureHostActive,
    }),
    [
      agents,
      identities,
      selectedAgent,
      workspaceStates,
      openTasks,
      parentGestureRef,
      dragGestureHostActive,
    ],
  );
  if (query.isPending) return <Text style={styles.hint}>{t("swarm.sidebar.loadingAgents")}</Text>;
  if (query.isError)
    return (
      <View>
        <Text style={styles.hint}>{query.error.message}</Text>
        <RetryButton onRetry={retry}>{t("common.actions.retry")}</RetryButton>
      </View>
    );
  return (
    <View>
      <View style={styles.sectionHeader}>
        <Text style={styles.sectionTitle} numberOfLines={1}>
          {showHost && hostLabel
            ? t("swarm.sidebar.plannersOnHost", { host: hostLabel })
            : t("swarm.sidebar.planners")}
        </Text>
      </View>
      <DraggableList
        testID={`swarm-planner-list-${plugin.serverId}`}
        data={orderedPlanners}
        keyExtractor={agentKeyExtractor}
        renderItem={renderPlanner}
        onDragEnd={onDragEnd}
        extraData={plannerExtraData}
        scrollEnabled={false}
        useDragHandle
        nestable={isNative}
        simultaneousGestureRef={parentGestureRef}
        gestureHostPresented={dragGestureHostActive}
        containerStyle={styles.members}
      />
      {planners.length === 0 ? (
        <>
          <Text style={styles.hint}>{t("swarm.sidebar.noPlanners")}</Text>
          <Text style={styles.hint}>{t("swarm.sidebar.declarePlanners")}</Text>
        </>
      ) : null}
      <SwarmMessageSeatSheet
        serverId={plugin.serverId}
        seat={messageTarget}
        ccSupported={query.data?.features?.includes("cc") ?? false}
        onClose={closeMessage}
        onSent={retry}
      />
    </View>
  );
}

function RetryButton({ onRetry, children }: { onRetry: () => void; children: ReactNode }) {
  const retry = useCallback(onRetry, [onRetry]);
  return (
    <Button variant="ghost" size="sm" onPress={retry}>
      {children}
    </Button>
  );
}

/** The Classical/Swarm switch, drawn in place of the sidebar section title. */
export function SwarmSidebarModePicker() {
  const { t } = useTranslation();
  const { mode, setMode } = useSwarmSidebar();
  return (
    <SegmentedControl
      options={modes.map((option) => ({
        value: option.value,
        testID: option.testID,
        label: t(option.value === "classical" ? "swarm.sidebar.classical" : "swarm.sidebar.swarm"),
      }))}
      value={mode}
      onValueChange={setMode}
      size="sm"
      testID="swarm-sidebar-mode"
    />
  );
}

function SwarmSidebarModeRow() {
  return (
    <View style={styles.modeRow} testID="swarm-sidebar-mode-row">
      <SwarmSidebarModePicker />
    </View>
  );
}

/**
 * The rows the sidebar list starts with: upstream's leading rows, then the Classical/Swarm
 * switch. Both modes draw the switch in the same place, so it never moves when the mode changes.
 */
export function useSwarmSidebarLeading(leading: ReactNode): ReactNode {
  return useMemo(
    () => (
      <>
        {leading}
        <SwarmSidebarModeRow />
      </>
    ),
    [leading],
  );
}

// Classical mode shows the workspace list it wraps. Swarm mode replaces it with the seat roster
// and keeps the same leading rows, mode switch included, at the top of its own scroll view.
export function SwarmSidebar({
  children,
  leading,
  parentGestureRef,
  dragGestureHostActive,
}: SwarmSidebarGestureProps & { children: ReactNode; leading: ReactNode }) {
  const { t } = useTranslation();
  const mode = useSwarmSidebar((state) => state.mode);
  const installations = usePluginInstallations("paseo-swarm");
  const nativeScrollGestureProps = useMemo(
    () => (parentGestureRef ? ({ simultaneousHandlers: parentGestureRef } as object) : undefined),
    [parentGestureRef],
  );
  if (mode === "classical") {
    return children;
  }
  const rosterContent = (
    <>
      {leading}
      <View style={styles.rosterBody}>
        {installations.map((plugin) => (
          <HostRoster
            key={plugin.serverId}
            plugin={plugin}
            showHost={installations.length > 1}
            parentGestureRef={parentGestureRef}
            dragGestureHostActive={dragGestureHostActive}
          />
        ))}
        {installations.length === 0 ? (
          <Text style={styles.hint}>{t("swarm.sidebar.connectHost")}</Text>
        ) : null}
      </View>
    </>
  );
  const swarmList = isNative ? (
    <NestableScrollContainer
      {...nativeScrollGestureProps}
      style={styles.list}
      contentContainerStyle={styles.listContent}
      showsVerticalScrollIndicator={false}
      testID="swarm-sidebar-list"
    >
      {rosterContent}
    </NestableScrollContainer>
  ) : (
    <ScrollView
      style={styles.list}
      contentContainerStyle={styles.listContent}
      showsVerticalScrollIndicator={false}
      testID="swarm-sidebar-list"
    >
      {rosterContent}
    </ScrollView>
  );
  // Supervisor rows are workspace rows; they open their seat, but the row's own hooks need the
  // sidebar's workspace switch, which the Classical list provides for its rows.
  return (
    <SidebarWorkspaceSwitchProvider>
      <View style={styles.container}>{swarmList}</View>
    </SidebarWorkspaceSwitchProvider>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: { flex: 1 },
  modeRow: {
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
  },
  list: { flex: 1 },
  // The leading rows, mode switch included, sit at the content origin exactly as in Classical, so
  // switching modes never moves the switch.
  listContent: { paddingBottom: theme.spacing[4] },
  // Keep the Swarm list in the same outer rail as Classical. The rows below intentionally
  // reuse the same 8px content inset instead of compensating with per-row padding.
  rosterBody: {
    paddingHorizontal: theme.spacing[2],
    paddingTop: 2,
  },
  sectionHeader: {
    minHeight: 36,
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    justifyContent: "center",
  },
  sectionTitle: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  members: { width: "100%" },
  projectRow: {
    position: "relative",
    minHeight: 36,
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    marginBottom: theme.spacing[1],
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    userSelect: "none",
  },
  projectRowHovered: { backgroundColor: theme.colors.surfaceSidebarHover },
  projectRowSelected: { backgroundColor: theme.colors.surfaceSidebarSelected },
  projectRowPressed: {
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
  },
  projectRowLeft: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  projectTitle: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
    fontWeight: "400",
    minWidth: 0,
    flexShrink: 1,
  },
  tooltipText: {
    fontSize: theme.fontSize.base,
    color: theme.colors.popoverForeground,
  },
  swarmLabel: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    minWidth: 0,
    flexShrink: 2,
  },
  projectTrailingActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
  },
  projectIconActionButton: {
    width: 24,
    height: 24,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  workspaceRow: {
    position: "relative",
    minHeight: 36,
    marginBottom: theme.spacing[0.5],
    paddingVertical: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.lg,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: theme.spacing[2],
    userSelect: "none",
  },
  workspaceRowSelected: { backgroundColor: theme.colors.surfaceSidebarSelected },
  workspaceRowHovered: { backgroundColor: theme.colors.surfaceSidebarHover },
  workspaceRowPressed: {
    backgroundColor: theme.colors.surface2,
    borderRadius: theme.borderRadius.lg,
  },
  // Row selection is a sibling of its controls so menu/portal presses cannot activate it.
  rowSelectionTarget: {
    ...StyleSheet.absoluteFill,
    borderRadius: theme.borderRadius.lg,
  },
  workspaceRowMain: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    flex: 1,
    minWidth: 0,
  },
  supervisorStatusSlot: {
    width: theme.iconSize.md,
    height: 20,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  workspaceTitle: {
    color: theme.colors.foreground,
    opacity: 0.76,
    fontSize: theme.fontSize.base,
    lineHeight: 20,
    flex: 1,
    minWidth: 0,
  },
  standInActions: {
    flexDirection: "row",
    alignItems: "center",
    gap: 2,
    flexShrink: 0,
  },
  standInActionButton: {
    width: 20,
    height: 20,
    borderRadius: theme.borderRadius.md,
    alignItems: "center",
    justifyContent: "center",
    flexShrink: 0,
  },
  teamTrigger: {
    width: 24,
    height: 24,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
    borderRadius: theme.borderRadius.md,
  },
  rosterAction: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[2],
    paddingVertical: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
  },
  teamTriggerCompact: { width: 44, height: 44 },
  rosterActionText: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  rosterCard: {
    width: 320,
    padding: theme.spacing[2],
  },
  rosterScroll: { flexShrink: 1, minHeight: 0 },
  rosterTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    padding: theme.spacing[2],
  },
  rosterEntry: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    padding: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
  },
  rosterEntryText: { flex: 1, minWidth: 0 },
  rosterStatusSlot: {
    width: 14,
    height: 14,
    flexShrink: 0,
    alignItems: "center",
    justifyContent: "center",
  },
  rosterEntryMain: {
    flex: 1,
    minWidth: 0,
    minHeight: 28,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
  },
  rosterEntryMainCompact: { minHeight: 44 },
  rosterTasks: { flexShrink: 0 },
  rosterName: { color: theme.colors.foreground, fontSize: theme.fontSize.base },
  rosterMeta: { color: theme.colors.foregroundMuted, fontSize: theme.fontSize.sm },
  hint: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    padding: theme.spacing[3],
  },
}));
