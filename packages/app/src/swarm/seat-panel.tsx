import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Text, View } from "react-native";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import { useTranslation } from "react-i18next";
import Armchair from "lucide-react-native/icons/armchair";
import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronUp from "lucide-react-native/icons/chevron-up";
import Clock from "lucide-react-native/icons/clock";
import Inbox from "lucide-react-native/icons/inbox";
import Paperclip from "lucide-react-native/icons/paperclip";
import SquareArrowOutUpRight from "lucide-react-native/icons/square-arrow-out-up-right";
import X from "lucide-react-native/icons/x";
import { useShallow } from "zustand/shallow";
import { AdaptiveModalSheet } from "@/components/adaptive-modal-sheet";
import { Button } from "@/components/ui/button";
import { PressHighlight } from "@/components/ui/press-highlight";
import { CONTROL_HEIGHTS } from "@/components/ui/control-geometry";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Composer } from "@/composer";
import { ComposerDock } from "@/composer/dock";
import { useAgentInputDraft } from "@/composer/draft/input-draft";
import type { MessagePayload } from "@/composer/types";
import { useRetainedPanelActive } from "@/components/retained-panel";
import { isNative } from "@/constants/platform";
import { KeyboardTranslateView } from "@/keyboard/shift";
import { AgentChatRouteProvider, type AgentChatRoute } from "@/panels/agent-chat-route";
import { AgentPanelContent, type ConversationSurface } from "@/panels/agent-panel";
import { workspaceRef } from "@/workspace/ref";
import { useOptionalPaneContext, usePaneContext, usePaneFocus } from "@/panels/pane-context";
import { definePanel, type PanelDescriptor } from "@/panels/panel-registry";
import { RetainedChatContent } from "@/panels/retained-chat-content";
import { useInstalledPlugin } from "@/plugins/registry";
import { useHosts } from "@/runtime/host-runtime";
import type { InstalledPlugin } from "@/plugins/types";
import { selectAgentTurnPresentation, useSessionStore } from "@/stores/session-store";
import { ICON_SIZE, type Theme } from "@/styles/theme";
import { deriveSidebarStateBucket } from "@/utils/sidebar-agent-state";
import { formatTimeAgo } from "@/utils/time";
import { navigateToAgent } from "@/utils/navigate-to-agent";
import type { WorkspaceFileOpenRequest } from "@/workspace/file-open";
import { SwarmCcLine } from "./cc-line";
import { openSwarmTasks } from "./navigation";
import { useSwarmRoster, useSwarmSeat, type SeatDelivery, type SwarmSeat } from "./roster";
import { useSeatAgentTimeline } from "./seat-agent-timeline";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { DeliveredArtifacts } from "./artifact-views";
import { SwarmInlineLink } from "./inline-link";
import { useSwarmCanonicalLinkPress } from "./canonical-links";
import {
  sendSeatMail,
  seatRecipient,
  supportsSeatMailAttachments,
  useUndeliveredSeatMail,
} from "./seat-mail";
import { defaultSwarmCc } from "./task-model";
import { seatSeenKey, useSeatSeen } from "./seat-seen-store";
import {
  latestHandover,
  seatConversationAgentId,
  seatOccupants,
  type SeatHandover,
  type SeatMail,
  type SeatOccupant,
} from "./seat-model";

export const ThemedSeatIcon = withUnistyles(Armchair);
const ThemedChevronDown = withUnistyles(ChevronDown);
const ThemedClock = withUnistyles(Clock);
const ThemedPaperclip = withUnistyles(Paperclip);
const ThemedInbox = withUnistyles(Inbox);

const mutedColorMapping = (theme: Theme) => ({ color: theme.colors.foregroundMuted });

// A seat's conversation: the person talks to the seat, and the seat's current occupant answers.
// Sends go through the seat's mailbox, so they reach whichever agent holds the seat when they are
// delivered, and an empty seat starts its agent with the first one.
//
// serverId is the host that keeps the seat's swarm. agentServerId is the host whose workspace shows
// the conversation, which differs for a worker seat that runs on a connected host.
export function SeatConversation({
  serverId,
  agentServerId,
  seatId,
  workspaceId,
  isPaneFocused,
  onOpenWorkspaceFile,
}: {
  serverId: string;
  agentServerId?: string;
  seatId: string;
  workspaceId: string | null;
  isPaneFocused: boolean;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
}) {
  const { t } = useTranslation();
  const plugin = useInstalledPlugin(serverId, "paseo-swarm");
  const { seat, deliveries, isPending, error } = useSwarmSeat(plugin, seatId);
  if (!plugin) {
    return (
      <SeatMessage
        text={
          agentServerId && agentServerId !== serverId
            ? t("swarm.seat.rosterUnavailable")
            : t("swarm.tasks.swarmUnavailable")
        }
      />
    );
  }
  if (!seat) {
    if (isPending) return <SeatMessage text={t("swarm.seat.loading")} />;
    return <SeatMessage text={error?.message ?? t("swarm.seat.missing")} />;
  }
  return (
    <SeatConversationContent
      plugin={plugin}
      agentServerId={agentServerId ?? serverId}
      seat={seat}
      deliveries={deliveries}
      workspaceId={workspaceId}
      isPaneFocused={isPaneFocused}
      onOpenWorkspaceFile={onOpenWorkspaceFile}
    />
  );
}

const NO_CC: string[] = [];

// Who the person's messages to the seat are copied to: the seat's manager by default, so steering
// a seat directly does not leave its manager out. Removing it holds for this conversation until
// the default is offered again.
function useSeatCc(plugin: InstalledPlugin, seat: SwarmSeat) {
  const roster = useSwarmRoster(plugin).data;
  const recipient = seatRecipient(seat);
  const supported = roster?.features?.includes("cc") ?? false;
  const defaultCc = useMemo(
    () => (supported && roster ? defaultSwarmCc(roster.agents, recipient) : NO_CC),
    [recipient, roster, supported],
  );
  const [chosen, setChosen] = useState<{ seatId: string; cc: string[] } | null>(null);
  const cc = chosen?.seatId === seat.id ? chosen.cc : defaultCc;
  const remove = useCallback(
    (name: string) => setChosen({ seatId: seat.id, cc: cc.filter((entry) => entry !== name) }),
    [cc, seat.id],
  );
  const restore = useCallback(() => setChosen(null), []);
  return { supported, cc, defaultCc, remove, restore };
}

// The standalone seat screen has no pane; it shows only the empty seat until the seat has a
// workspace, then moves to the seat's tab there.
function useSeatSurface(): ConversationSurface | null {
  const pane = useOptionalPaneContext();
  const tabId = pane?.tabId ?? null;
  const host = pane?.host ?? null;
  return useMemo<ConversationSurface | null>(
    () => (tabId && host ? { kind: "pane", id: tabId, host } : null),
    [host, tabId],
  );
}

function SeatConversationContent({
  plugin,
  agentServerId,
  seat,
  deliveries,
  workspaceId,
  isPaneFocused,
  onOpenWorkspaceFile,
}: {
  plugin: InstalledPlugin;
  agentServerId: string;
  seat: SwarmSeat;
  deliveries: SeatDelivery[];
  workspaceId: string | null;
  isPaneFocused: boolean;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
}) {
  const { t } = useTranslation();
  const active = useRetainedPanelActive();
  const occupants = useMemo(() => seatOccupants(seat), [seat]);
  const currentAgentId = seatConversationAgentId(seat);
  const [viewedAgentId, setViewedAgentId] = useState<string | null>(null);
  // An occupant you were reading that is gone from the list, or became current, falls back.
  const viewedPast = occupants.find(
    (occupant) => !occupant.current && occupant.paseoAgentId === viewedAgentId,
  );
  const shownAgentId = viewedPast?.paseoAgentId ?? currentAgentId;
  const shownOccupant = occupants.find((occupant) => occupant.paseoAgentId === shownAgentId);
  // A remote seat's conversation shows only in its host's workspace; elsewhere the seat takes mail.
  const showsConversation = !seat.host || seat.host === agentServerId;
  useSeatAgentTimeline(
    agentServerId,
    workspaceId && showsConversation ? shownAgentId : null,
    active,
  );
  const handover = useMemo(() => latestHandover(seat), [seat]);
  const mail = useUndeliveredSeatMail(plugin, seat, active);
  const name = seatRecipient(seat);

  const copies = useSeatCc(plugin, seat);
  const attachmentsSupported = supportsSeatMailAttachments(useSwarmRoster(plugin).data?.features);
  const seatRef = useRef(seat);
  seatRef.current = seat;
  const ccRef = useRef(copies.cc);
  ccRef.current = copies.cc;
  const submit = useCallback(
    async ({ text, attachments }: MessagePayload) => {
      if (attachments.length > 0 && !attachmentsSupported) {
        throw new Error(t("swarm.seat.attachmentsNeedUpdate"));
      }
      await sendSeatMail(plugin, seatRef.current, text, ccRef.current, attachments);
    },
    [attachmentsSupported, plugin, t],
  );
  const showCurrent = useCallback(() => setViewedAgentId(null), []);
  const seatKey = seatSeenKey(plugin.serverId, seat.id);
  const seeResult = useSeatSeen((state) => state.seeResult);
  const seenResult = useSeatSeen((state) => state.results[seatKey] ?? null);
  const [resultsOpen, setResultsOpen] = useState(false);
  const newestResult = deliveries[0]?.activityId ?? null;
  const openResults = useCallback(() => {
    setResultsOpen(true);
    if (newestResult) seeResult(seatKey, newestResult);
  }, [newestResult, seatKey, seeResult]);
  const closeResults = useCallback(() => setResultsOpen(false), []);
  const dismissResult = useCallback(() => {
    if (newestResult) seeResult(seatKey, newestResult);
  }, [newestResult, seatKey, seeResult]);
  // A remote seat's workspace is on its host, and its Tasks are on this one; its results open no
  // Tasks tab.
  const resultsWorkspaceId = seat.host ? null : (seat.workspaceId ?? workspaceId);
  const aboveInput = useMemo(
    () => (
      <>
        <SeatComposerNotices pending={seat.pending ?? null} mail={mail} />
        {copies.supported ? (
          <View style={styles.ccLine}>
            <SwarmCcLine
              recipient={name}
              cc={copies.cc}
              defaultCc={copies.defaultCc}
              onRemove={copies.remove}
              onRestore={copies.restore}
            />
          </View>
        ) : null}
      </>
    ),
    [copies, mail, name, seat.pending],
  );
  const route = useMemo<AgentChatRoute>(
    () => ({
      submit,
      placeholder: t("swarm.seat.placeholder", { name }),
      aboveInput,
      composerReplacement: viewedPast ? (
        <PastStintBar occupant={viewedPast} onShowCurrent={showCurrent} />
      ) : undefined,
    }),
    [aboveInput, name, showCurrent, submit, t, viewedPast],
  );

  return (
    <View style={styles.screen} testID={`swarm-seat-${seat.id}`}>
      <SeatHeader
        serverId={agentServerId}
        seat={seat}
        occupants={occupants}
        shown={shownOccupant ?? null}
        onShow={setViewedAgentId}
        results={deliveries.length}
        unreadResults={newestResult !== null && newestResult !== seenResult}
        onOpenResults={openResults}
      />
      {seat.host ? <SeatRemoteNote host={seat.host} rosterServerId={plugin.serverId} /> : null}
      {handover && !viewedPast ? (
        <HandoverRow handover={handover} seatKey={seatKey} onShow={setViewedAgentId} />
      ) : null}
      {deliveries[0] && newestResult !== seenResult ? (
        <SeatResultBar delivery={deliveries[0]} onOpen={openResults} onDismiss={dismissResult} />
      ) : null}
      <SeatResultsSheet
        visible={resultsOpen}
        onClose={closeResults}
        serverId={plugin.serverId}
        workspaceId={resultsWorkspaceId}
        deliveries={deliveries}
      />
      <SeatConversationBody
        plugin={plugin}
        agentServerId={agentServerId}
        seat={seat}
        shownAgentId={shownAgentId}
        workspaceId={workspaceId}
        showsConversation={showsConversation}
        route={route}
        isPaneFocused={isPaneFocused}
        onOpenWorkspaceFile={onOpenWorkspaceFile}
        submit={submit}
        aboveInput={aboveInput}
      />
    </View>
  );
}

// The shown occupant's conversation where this view can show it, or the seat's composer.
function SeatConversationBody({
  plugin,
  agentServerId,
  seat,
  shownAgentId,
  workspaceId,
  showsConversation,
  route,
  isPaneFocused,
  onOpenWorkspaceFile,
  submit,
  aboveInput,
}: {
  plugin: InstalledPlugin;
  agentServerId: string;
  seat: SwarmSeat;
  shownAgentId: string | null;
  workspaceId: string | null;
  showsConversation: boolean;
  route: AgentChatRoute;
  isPaneFocused: boolean;
  onOpenWorkspaceFile?: (request: WorkspaceFileOpenRequest) => void;
  submit: (payload: MessagePayload) => Promise<void>;
  aboveInput: ReactNode;
}) {
  const surface = useSeatSurface();
  const shownTarget = useMemo(
    () => (shownAgentId ? { kind: "agent" as const, agentId: shownAgentId } : null),
    [shownAgentId],
  );
  if (shownAgentId && shownTarget && workspaceId && surface && showsConversation) {
    return (
      <AgentChatRouteProvider value={route}>
        <RetainedChatContent>
          <AgentPanelContent
            key={shownAgentId}
            serverId={agentServerId}
            workspace={workspaceRef(agentServerId, workspaceId)}
            target={shownTarget}
            surface={surface}
            isPaneFocused={isPaneFocused}
            onOpenWorkspaceFile={onOpenWorkspaceFile}
          />
        </RetainedChatContent>
      </AgentChatRouteProvider>
    );
  }
  return (
    <EmptySeat
      serverId={plugin.serverId}
      seat={seat}
      workspaceId={showsConversation ? workspaceId : null}
      remote={!showsConversation}
      isPaneFocused={isPaneFocused}
      submit={submit}
      aboveInput={aboveInput}
    />
  );
}

function useHostLabel(serverId: string): string {
  const hosts = useHosts();
  return hosts.find((host) => host.serverId === serverId)?.label ?? serverId;
}

// Says where a remote seat runs and which host keeps it: its agent works on one host, while its
// mail, Tasks and controls stay with the swarm on the other.
function SeatRemoteNote({ host, rosterServerId }: { host: string; rosterServerId: string }) {
  const { t } = useTranslation();
  const hostLabel = useHostLabel(host);
  const rosterLabel = useHostLabel(rosterServerId);
  return (
    <Text style={styles.remoteNote} numberOfLines={2} testID="swarm-seat-remote">
      {t("swarm.seat.remoteNote", { host: hostLabel, roster: rosterLabel })}
    </Text>
  );
}

// The newest result the person has not seen, pinned under the header on one line. Opening it
// shows every result; closing it keeps it closed until a newer result arrives.
function SeatResultBar({
  delivery,
  onOpen,
  onDismiss,
}: {
  delivery: SeatDelivery;
  onOpen: () => void;
  onDismiss: () => void;
}) {
  const { t } = useTranslation();
  const label =
    delivery.taskState === "open" ? t("swarm.tasks.stageResult") : t("swarm.tasks.result");
  return (
    <View style={styles.resultBar} testID="swarm-seat-result-bar">
      <PressHighlight
        style={styles.resultBarOpen}
        highlightStyle={styles.resultBarPressed}
        onPress={onOpen}
        accessibilityRole="button"
        accessibilityLabel={t("swarm.seat.openResults")}
        testID="swarm-seat-result-bar-open"
      >
        <ThemedInbox size={ICON_SIZE.sm} uniProps={mutedColorMapping} />
        <Text style={styles.resultBarText} numberOfLines={1}>
          <Text style={styles.resultBarLabel}>{label}</Text>
          {` · ${delivery.taskTitle} · ${formatTimeAgo(new Date(delivery.createdAt))}`}
        </Text>
      </PressHighlight>
      <Button
        variant="ghost"
        size="sm"
        leftIcon={X}
        onPress={onDismiss}
        accessibilityLabel={t("swarm.seat.dismissResult")}
        testID="swarm-seat-result-bar-dismiss"
      />
    </View>
  );
}

// Results the seat delivered to the person, newest first, so a reply the seat did not repeat in
// its own words is still in reach of its conversation. They open in a sheet, so the conversation
// keeps its room however long they are.
function SeatResultsSheet({
  visible,
  onClose,
  serverId,
  workspaceId,
  deliveries,
}: {
  visible: boolean;
  onClose: () => void;
  serverId: string;
  workspaceId: string | null;
  deliveries: SeatDelivery[];
}) {
  const { t } = useTranslation();
  const header = useMemo(() => ({ title: t("swarm.seat.deliveries") }), [t]);
  // Read here, outside the sheet's portal, which the pane's link handler does not reach. A link
  // the pane opens closes the sheet so the person sees where it went.
  const paneOpenLink = useSwarmCanonicalLinkPress();
  const openLink = useMemo(() => {
    if (!paneOpenLink) return null;
    return (uri: string) => {
      const result = paneOpenLink(uri);
      if (result === false) onClose();
      return result;
    };
  }, [onClose, paneOpenLink]);
  return (
    <AdaptiveModalSheet
      header={header}
      visible={visible}
      onClose={onClose}
      testID="swarm-seat-deliveries"
    >
      <View style={styles.deliveriesRows}>
        {deliveries.map((delivery, index) => (
          <SeatDeliveryRow
            key={delivery.activityId}
            serverId={serverId}
            workspaceId={workspaceId}
            delivery={delivery}
            first={index === 0}
            onNavigate={onClose}
            onOpenLink={openLink}
          />
        ))}
      </View>
    </AdaptiveModalSheet>
  );
}

// One result, whole: its words render as Markdown so its links open, and its Task opens from the
// line above it.
function SeatDeliveryRow({
  serverId,
  workspaceId,
  delivery,
  first,
  onNavigate,
  onOpenLink,
}: {
  serverId: string;
  workspaceId: string | null;
  delivery: SeatDelivery;
  first: boolean;
  onNavigate: () => void;
  onOpenLink: ((uri: string) => boolean) | null;
}) {
  const { t } = useTranslation();
  const { taskId } = delivery;
  const open = useCallback(() => {
    if (!workspaceId) return;
    onNavigate();
    openSwarmTasks({ serverId, workspaceId, agentName: "", taskId });
  }, [onNavigate, taskId, serverId, workspaceId]);
  const rowStyle = useMemo(() => [styles.delivery, !first && styles.deliveryDivided], [first]);
  return (
    <View style={rowStyle} testID={`swarm-seat-delivery-${delivery.activityId}`}>
      <View style={styles.deliveryMeta}>
        <Text style={styles.deliveryLabel}>
          {delivery.taskState === "open" ? t("swarm.tasks.stageResult") : t("swarm.tasks.result")}
          {delivery.as === "cc" ? ` · ${t("swarm.seat.deliveryCopied")}` : ""}
          {` · ${formatTimeAgo(new Date(delivery.createdAt))} ·`}
        </Text>
        <SwarmInlineLink
          label={delivery.taskTitle}
          onPress={open}
          disabled={!workspaceId}
          accessibilityLabel={t("swarm.seat.openTask", { title: delivery.taskTitle })}
          testID={`swarm-seat-delivery-open-${delivery.activityId}`}
        />
      </View>
      <MarkdownRenderer text={delivery.body} compact onLinkPress={onOpenLink ?? undefined} />
      <DeliveredArtifacts
        artifacts={delivery.artifacts}
        onOpenLink={onOpenLink}
        testID={`swarm-seat-delivery-artifacts-${delivery.activityId}`}
      />
    </View>
  );
}

function SeatMessage({ text }: { text: string }) {
  return (
    <View style={styles.screen}>
      <Text style={styles.message}>{text}</Text>
    </View>
  );
}

function occupantLabel(
  t: ReturnType<typeof useTranslation>["t"],
  occupant: Pick<SeatOccupant, "number" | "provider">,
) {
  return occupant.provider
    ? t("swarm.seat.occupantWithProvider", {
        number: occupant.number,
        provider: occupant.provider,
      })
    : t("swarm.seat.occupant", { number: occupant.number });
}

function occupantDescription(
  t: ReturnType<typeof useTranslation>["t"],
  seat: SwarmSeat,
  occupant: SeatOccupant,
) {
  if (occupant.current) {
    return seat.paseoAgentId ? t("swarm.seat.inSeat") : t("swarm.seat.arriving");
  }
  return t("swarm.seat.left", {
    time: occupant.retiredAt ? formatTimeAgo(new Date(occupant.retiredAt)) : "",
    reason: occupant.reason ?? "",
  });
}

function SeatHeader({
  serverId,
  seat,
  occupants,
  shown,
  onShow,
  results,
  unreadResults,
  onOpenResults,
}: {
  serverId: string;
  seat: SwarmSeat;
  occupants: SeatOccupant[];
  shown: SeatOccupant | null;
  onShow: (paseoAgentId: string | null) => void;
  results: number;
  unreadResults: boolean;
  onOpenResults: () => void;
}) {
  const { t } = useTranslation();
  const openAgentTab = useCallback(() => {
    if (!shown) return;
    // A seat's occupant stays its agent after Paseo archives it, so its tab must survive pruning.
    navigateToAgent({
      serverId,
      agentId: shown.paseoAgentId,
      workspaceId: seat.workspaceId,
      pin: true,
    });
  }, [seat.workspaceId, serverId, shown]);
  return (
    <View style={styles.header}>
      <ThemedSeatIcon size={ICON_SIZE.md} uniProps={mutedColorMapping} />
      <View style={styles.headerTitle}>
        <Text style={styles.seatName} numberOfLines={1}>
          {seatRecipient(seat)}
        </Text>
        <Text style={styles.seatRole} numberOfLines={1}>
          {[t(`swarm.roles.${seat.roleClass}`), seat.role].filter(Boolean).join(" · ")}
        </Text>
      </View>
      {occupants.length > 0 ? (
        <DropdownMenu compactMode="sheet">
          <DropdownMenuTrigger
            accessibilityRole="button"
            accessibilityLabel={t("swarm.seat.occupants")}
            style={styles.occupantsTrigger}
            testID="swarm-seat-occupants"
          >
            <Text style={styles.occupantsLabel} numberOfLines={1}>
              {shown ? occupantLabel(t, shown) : t("swarm.seat.noAgent")}
            </Text>
            <ThemedChevronDown size={ICON_SIZE.sm} uniProps={mutedColorMapping} />
          </DropdownMenuTrigger>
          <DropdownMenuContent
            align="end"
            side="bottom"
            minWidth={240}
            sheetTitle={t("swarm.seat.occupants")}
          >
            {occupants.map((occupant) => (
              <OccupantItem
                key={occupant.paseoAgentId}
                seat={seat}
                occupant={occupant}
                selected={occupant.paseoAgentId === shown?.paseoAgentId}
                onShow={onShow}
              />
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      ) : (
        <Text style={styles.occupantsLabel}>{t("swarm.seat.noAgent")}</Text>
      )}
      {results > 0 ? (
        <View>
          <Button
            variant="ghost"
            size="sm"
            leftIcon={Inbox}
            onPress={onOpenResults}
            accessibilityLabel={t("swarm.seat.openResults")}
            testID="swarm-seat-results"
          >
            {String(results)}
          </Button>
          {unreadResults ? (
            <View style={styles.unreadDot} testID="swarm-seat-results-unread" />
          ) : null}
        </View>
      ) : null}
      {shown ? (
        <Button
          variant="ghost"
          size="sm"
          leftIcon={SquareArrowOutUpRight}
          accessibilityLabel={t("swarm.seat.openAgentTab", { occupant: occupantLabel(t, shown) })}
          onPress={openAgentTab}
          testID="swarm-seat-open-agent"
        />
      ) : null}
    </View>
  );
}

function OccupantItem({
  seat,
  occupant,
  selected,
  onShow,
}: {
  seat: SwarmSeat;
  occupant: SeatOccupant;
  selected: boolean;
  onShow: (paseoAgentId: string | null) => void;
}) {
  const { t } = useTranslation();
  const handleSelect = useCallback(
    () => onShow(occupant.current ? null : occupant.paseoAgentId),
    [occupant, onShow],
  );
  return (
    <DropdownMenuItem
      selected={selected}
      showSelectedCheck
      description={occupantDescription(t, seat, occupant)}
      onSelect={handleSelect}
      testID={`swarm-seat-occupant-${occupant.number}`}
    >
      {occupantLabel(t, occupant)}
    </DropdownMenuItem>
  );
}

// Where the current occupant took the seat over, and what it actually knows: a new agent has
// none of the earlier conversation, and a returning one remembers only its own. One line until
// opened; closing it keeps it closed until the next handover.
function HandoverRow({
  handover,
  seatKey,
  onShow,
}: {
  handover: SeatHandover;
  seatKey: string;
  onShow: (paseoAgentId: string | null) => void;
}) {
  const { t } = useTranslation();
  const handoverKey = `${handover.at}:${handover.to}`;
  const dismissed = useSeatSeen((state) => state.handovers[seatKey] === handoverKey);
  const seeHandover = useSeatSeen((state) => state.seeHandover);
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  const dismiss = useCallback(
    () => seeHandover(seatKey, handoverKey),
    [handoverKey, seatKey, seeHandover],
  );
  const showPrevious = useCallback(
    () => onShow(handover.fromAgentId),
    [handover.fromAgentId, onShow],
  );
  if (dismissed) return null;
  const time = formatTimeAgo(new Date(handover.at));
  const values = { from: handover.from, to: handover.to, time, reason: handover.reason };
  return (
    <View style={styles.handover} testID="swarm-seat-handover">
      <View style={styles.handoverLine}>
        <Text style={styles.handoverText} numberOfLines={expanded ? undefined : 1}>
          {handover.returning
            ? t("swarm.seat.handover.returning", values)
            : t("swarm.seat.handover.new", values)}
        </Text>
        <Button
          variant="ghost"
          size="sm"
          leftIcon={expanded ? ChevronUp : ChevronDown}
          onPress={toggle}
          accessibilityLabel={t("swarm.seat.handover.given")}
          testID="swarm-seat-handover-toggle"
        />
        <Button
          variant="ghost"
          size="sm"
          leftIcon={X}
          onPress={dismiss}
          accessibilityLabel={t("swarm.seat.handover.dismiss")}
          testID="swarm-seat-handover-dismiss"
        />
      </View>
      {expanded ? (
        <>
          <Text style={styles.handoverDetail}>
            {handover.returning
              ? t("swarm.seat.handover.givenReturning", values)
              : t("swarm.seat.handover.givenNew", values)}
          </Text>
          <View style={styles.handoverActions}>
            <Button variant="ghost" size="sm" onPress={showPrevious}>
              {t("swarm.seat.handover.showPrevious", { from: handover.from })}
            </Button>
          </View>
        </>
      ) : null}
    </View>
  );
}

// Stands in for the composer while you read an earlier occupant, on the composer's own rail: that
// occupant no longer holds the seat, so nothing typed here could reach it.
function PastStintBar({
  occupant,
  onShowCurrent,
}: {
  occupant: SeatOccupant;
  onShowCurrent: () => void;
}) {
  const { t } = useTranslation();
  return (
    <KeyboardTranslateView style={styles.pastContainer}>
      <View style={styles.pastRail}>
        <View style={styles.pastBar} testID="swarm-seat-past">
          <Text style={styles.pastText}>
            {t("swarm.seat.viewingPast", {
              number: occupant.number,
              time: occupant.retiredAt ? formatTimeAgo(new Date(occupant.retiredAt)) : "",
            })}
          </Text>
          <Button variant="secondary" size="sm" onPress={onShowCurrent} testID="swarm-seat-current">
            {t("swarm.seat.backToCurrent")}
          </Button>
        </View>
      </View>
    </KeyboardTranslateView>
  );
}

// What the next message will do to the seat, and the person's mail the occupant has not seen yet.
// They sit on the composer's rail, styled like the composer's own queue.
function SeatComposerNotices({
  pending,
  mail,
}: {
  pending: { kind: string; reason: string } | null;
  mail: SeatMail[];
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const toggle = useCallback(() => setExpanded((value) => !value), []);
  if (!pending && mail.length === 0) return null;
  // Failed messages and the newest one stand for the rest until opened, so a backed-up mailbox
  // does not push the conversation off the screen and a failure is never hidden.
  const shown = expanded
    ? mail
    : mail.filter((message, index) => message.status === "failed" || index === mail.length - 1);
  return (
    <View style={styles.notices}>
      {mail.length > shown.length || expanded ? (
        <View style={styles.mailToggle}>
          <Button
            variant="ghost"
            size="sm"
            leftIcon={expanded ? ChevronDown : ChevronUp}
            onPress={toggle}
            testID="swarm-seat-mail-toggle"
          >
            {expanded
              ? t("swarm.seat.showLatest")
              : t("swarm.seat.mailMore", { count: mail.length - shown.length })}
          </Button>
        </View>
      ) : null}
      {shown.map((message) => (
        <View key={message.id} style={styles.mailRow} testID={`swarm-seat-mail-${message.id}`}>
          {message.words ? (
            <Text style={styles.mailWords} numberOfLines={2} ellipsizeMode="tail">
              {message.words}
            </Text>
          ) : null}
          {message.attachmentCount > 0 ? (
            <View style={styles.mailAttachments}>
              <ThemedPaperclip size={ICON_SIZE.sm} uniProps={mutedColorMapping} />
              <Text style={styles.mailStatus}>
                {t("swarm.seat.mailAttachments", { count: message.attachmentCount })}
              </Text>
            </View>
          ) : null}
          <Text
            style={message.status === "failed" ? styles.mailFailed : styles.mailStatus}
            accessibilityRole={message.status === "failed" ? "alert" : undefined}
            numberOfLines={2}
          >
            {message.status === "failed"
              ? t("swarm.seat.mailFailed", { reason: message.lastError ?? "" })
              : t("swarm.seat.mailQueued")}
          </Text>
        </View>
      ))}
      {pending ? (
        <View style={styles.pending} testID="swarm-seat-pending">
          <ThemedClock size={ICON_SIZE.sm} uniProps={mutedColorMapping} />
          <Text style={styles.pendingText}>
            {t("swarm.seat.pending", { reason: pending.reason })}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function EmptySeat({
  serverId,
  seat,
  workspaceId,
  remote,
  isPaneFocused,
  submit,
  aboveInput,
}: {
  serverId: string;
  seat: SwarmSeat;
  workspaceId: string | null;
  // The seat's agent runs on a host whose conversation this view cannot show.
  remote: boolean;
  isPaneFocused: boolean;
  submit: (payload: MessagePayload) => Promise<void>;
  aboveInput: ReactNode;
}) {
  const { t } = useTranslation();
  const draftKey = `swarm-seat:${serverId}:${seat.id}`;
  const draft = useAgentInputDraft({ draftKey });
  const name = seatRecipient(seat);
  return (
    <View style={styles.empty}>
      <ComposerDock centered>
        <View style={styles.emptyBody}>
          <Text style={styles.emptyTitle}>
            {remote ? name : t("swarm.seat.startsSeat", { name })}
          </Text>
          <Text style={styles.message}>
            {remote ? t("swarm.seat.remoteHint") : t("swarm.seat.startsHint")}
          </Text>
        </View>
        <View style={styles.composer}>
          <Composer
            agentId={draftKey}
            serverId={serverId}
            workspaceId={workspaceId}
            isPaneFocused={isPaneFocused}
            onSubmitMessage={submit}
            queueWhileAgentRunning={false}
            placeholder={t("swarm.seat.placeholder", { name })}
            blurOnSubmit={isNative}
            textSource={draft.textSource}
            onChangeText={draft.editText}
            textReplacement={draft.textReplacement}
            attachments={draft.attachments}
            onChangeAttachments={draft.setAttachments}
            cwd=""
            getDraftRevision={draft.getRevision}
            clearDraft={draft.clear}
            aboveInput={aboveInput}
            autoFocus
          />
        </View>
      </ComposerDock>
    </View>
  );
}

function SwarmSeatPanel() {
  const { workspace, target, openFileInWorkspace } = usePaneContext();
  const { serverId, workspaceId } = workspace;
  const { isInteractive } = usePaneFocus();
  if (target.kind !== "swarm_seat") return null;
  return (
    <SeatConversation
      serverId={target.rosterServerId ?? serverId}
      agentServerId={serverId}
      seatId={target.seatId}
      workspaceId={workspaceId}
      isPaneFocused={isInteractive}
      onOpenWorkspaceFile={openFileInWorkspace}
    />
  );
}

function useSeatPanelDescriptor(
  target: { kind: "swarm_seat"; seatId: string; rosterServerId?: string },
  context: { serverId: string },
): PanelDescriptor {
  const { t } = useTranslation();
  const plugin = useInstalledPlugin(target.rosterServerId ?? context.serverId, "paseo-swarm");
  const { seat } = useSwarmSeat(plugin, target.seatId);
  const agentId = seat ? seatConversationAgentId(seat) : null;
  const state = useSessionStore(
    useShallow((store) => {
      const session = store.sessions[context.serverId];
      const agent = agentId
        ? (session?.agents?.get(agentId) ?? session?.agentDetails?.get(agentId) ?? null)
        : null;
      return {
        status: agent?.status ?? null,
        pendingPermissionCount: agent?.pendingPermissions.length ?? 0,
        requiresAttention: agent?.requiresAttention ?? false,
        attentionReason: agent?.attentionReason ?? null,
        isTurnActive: agentId ? selectAgentTurnPresentation(session, agentId).isActive : false,
      };
    }),
  );
  const label = seat ? seatRecipient(seat) : t("swarm.seat.tabLabel");
  return {
    label,
    subtitle: t("swarm.seat.tabLabel"),
    tooltip: label,
    titleState: seat ? "ready" : "loading",
    icon: ThemedSeatIcon,
    statusBucket: state.status
      ? deriveSidebarStateBucket({
          status: state.isTurnActive ? "running" : state.status,
          pendingPermissionCount: state.pendingPermissionCount,
          requiresAttention: state.requiresAttention,
          attentionReason: state.attentionReason,
        })
      : null,
    agentId,
  };
}

export const swarmSeatPanelRegistration = definePanel("swarm_seat", {
  component: SwarmSeatPanel,
  useDescriptor: useSeatPanelDescriptor,
});

const styles = StyleSheet.create((theme) => ({
  screen: {
    flex: 1,
    minHeight: 0,
    backgroundColor: theme.colors.surface0,
  },
  message: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    padding: theme.spacing[4],
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  // The seat name keeps its width ahead of the occupant label on a narrow screen; the occupant
  // trigger shrinks first.
  headerTitle: {
    flexGrow: 1,
    flexShrink: 0,
    flexBasis: "auto",
    maxWidth: "60%",
    minWidth: 0,
  },
  seatName: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  seatRole: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  // As tall as the sm button beside it, so the row reads as one line of controls. A long provider
  // name shrinks the label, not the seat name.
  occupantsTrigger: {
    flexDirection: "row",
    alignItems: "center",
    flexShrink: 1,
    minWidth: 0,
    maxWidth: "50%",
    minHeight: CONTROL_HEIGHTS.sm,
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[2],
    borderRadius: theme.borderRadius.md,
  },
  occupantsLabel: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  unreadDot: {
    position: "absolute",
    top: theme.spacing[1],
    right: theme.spacing[1],
    width: 8,
    height: 8,
    borderRadius: theme.borderRadius.full,
    backgroundColor: theme.colors.accent,
  },
  resultBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
    paddingLeft: theme.spacing[4],
    paddingRight: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  resultBarOpen: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[2],
    minHeight: CONTROL_HEIGHTS.sm,
  },
  resultBarPressed: {
    backgroundColor: theme.colors.surface2,
  },
  resultBarText: {
    flex: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  resultBarLabel: {
    color: theme.colors.foreground,
    fontWeight: theme.fontWeight.medium,
  },
  handoverLine: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  mailToggle: {
    alignItems: "flex-start",
  },
  handover: {
    gap: theme.spacing[1],
    paddingLeft: theme.spacing[4],
    paddingRight: theme.spacing[2],
    paddingVertical: theme.spacing[1],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
    backgroundColor: theme.colors.surface1,
  },
  handoverText: {
    flex: 1,
    minWidth: 0,
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
  },
  handoverActions: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: theme.spacing[2],
  },
  handoverDetail: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  pastContainer: {
    alignItems: "center",
    width: "100%",
    padding: theme.spacing[4],
  },
  pastRail: {
    width: "100%",
    maxWidth: theme.contentMaxWidth,
  },
  pastBar: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[3],
    backgroundColor: theme.colors.surface1,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius["2xl"],
    paddingVertical: theme.spacing[3],
    paddingHorizontal: theme.spacing[4],
  },
  pastText: {
    flex: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.base,
  },
  ccLine: {
    paddingHorizontal: theme.spacing[3],
    paddingBottom: theme.spacing[2],
  },
  deliveriesRows: { gap: theme.spacing[3], paddingBottom: theme.spacing[4] },
  delivery: {
    gap: theme.spacing[1],
  },
  deliveryDivided: {
    paddingTop: theme.spacing[3],
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
  },
  deliveryMeta: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  deliveryLabel: {
    flexShrink: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  notices: {
    gap: theme.spacing[2],
  },
  mailRow: {
    gap: theme.spacing[1],
    paddingHorizontal: theme.spacing[3],
    paddingVertical: theme.spacing[2],
    backgroundColor: theme.colors.surface1,
    borderRadius: theme.borderRadius.lg,
    borderWidth: theme.borderWidth[1],
    borderColor: theme.colors.border,
  },
  mailWords: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  mailStatus: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  mailAttachments: {
    flexDirection: "row",
    alignItems: "center",
    gap: theme.spacing[1],
  },
  mailFailed: {
    color: theme.colors.statusDanger,
    fontSize: theme.fontSize.sm,
  },
  pending: {
    flexDirection: "row",
    alignItems: "flex-start",
    gap: theme.spacing[2],
    paddingHorizontal: theme.spacing[3],
  },
  pendingText: {
    flex: 1,
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
  },
  empty: {
    flex: 1,
    minHeight: 0,
  },
  emptyBody: {
    alignItems: "center",
    gap: theme.spacing[1],
    padding: theme.spacing[4],
  },
  remoteNote: {
    color: theme.colors.foregroundMuted,
    fontSize: theme.fontSize.sm,
    paddingHorizontal: theme.spacing[4],
    paddingVertical: theme.spacing[2],
    borderBottomWidth: theme.borderWidth[1],
    borderBottomColor: theme.colors.border,
  },
  emptyTitle: {
    color: theme.colors.foreground,
    fontSize: theme.fontSize.base,
  },
  composer: {
    width: "100%",
    flexShrink: 1,
  },
}));
