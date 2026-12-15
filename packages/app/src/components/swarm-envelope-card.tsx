import { useCallback, useMemo, useState } from "react";
import { Text, View } from "react-native";
import { useTranslation } from "react-i18next";
import { StyleSheet, withUnistyles } from "react-native-unistyles";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import { mutedIconColorMapping } from "@/components/ui/icon-color";
import { ICON_SIZE } from "@/styles/theme";
import { MarkdownRenderer } from "@/components/markdown/renderer";
import { Button } from "@/components/ui/button";
import { isWeb } from "@/constants/platform";
import type { SwarmEnvelope } from "@/swarm/system-envelope";
import { linkSwarmEnvelopeFields } from "@/swarm/envelope-markdown";

export interface SwarmEnvelopeCardProps {
  envelope: SwarmEnvelope;
  original: string;
}

interface SwarmEnvelopeOriginalProps {
  original: string;
  expanded: boolean;
  onToggle: () => void;
}

const ThemedChevron = withUnistyles(ChevronRight);
const messageTextDataSet = { messageText: "true" };

export const swarmEnvelopeTitleKeys = {
  settings: "message.envelope.titles.settings",
  team: "message.envelope.titles.team",
  runtime: "message.envelope.titles.runtime",
  refresh: "message.envelope.titles.refresh",
  return: "message.envelope.titles.return",
} as const;

// Cards start collapsed unless the person chose to expand them. A prompt refresh is addressed to
// the agent and long, so it always starts collapsed; its title says what happened.
export function swarmEnvelopeStartsExpanded(
  kind: SwarmEnvelope["kind"],
  autoExpand: boolean,
): boolean {
  return autoExpand && kind !== "refresh";
}

// Field references open through the hosting pane's Swarm link handler; without one, the renderer
// consumes them instead of handing an app-internal URI to the browser.
export function SwarmEnvelopeBody({ envelope }: Pick<SwarmEnvelopeCardProps, "envelope">) {
  const text = useMemo(
    () => linkSwarmEnvelopeFields(envelope.kind, envelope.body),
    [envelope.kind, envelope.body],
  );
  return (
    <View style={styles.container} testID="swarm-envelope-body">
      <View dataSet={messageTextDataSet}>
        <MarkdownRenderer text={text} compact />
      </View>
    </View>
  );
}

export function SwarmEnvelopeOriginal({
  original,
  expanded,
  onToggle,
}: SwarmEnvelopeOriginalProps) {
  const { t } = useTranslation();
  const [focused, setFocused] = useState(false);
  const handleFocus = useCallback(() => setFocused(true), []);
  const handleBlur = useCallback(() => setFocused(false), []);
  const disclosureState = useMemo(() => ({ expanded }), [expanded]);
  const webExpandedState = useMemo(
    () => (isWeb ? ({ "aria-expanded": expanded } as const) : null),
    [expanded],
  );
  const toggleStyle = useMemo(
    () => [styles.originalToggle, focused && styles.originalToggleFocused],
    [focused],
  );
  const chevronStyle = useMemo(
    () => [styles.chevron, expanded && styles.chevronExpanded],
    [expanded],
  );
  const chevron = useMemo(
    () => (
      <View style={chevronStyle} testID="swarm-envelope-original-chevron">
        <ThemedChevron size={ICON_SIZE.sm} uniProps={mutedIconColorMapping} />
      </View>
    ),
    [chevronStyle],
  );

  return (
    <View style={styles.originalDisclosure} testID="swarm-envelope-original-section">
      <Button
        {...webExpandedState}
        variant="ghost"
        size="sm"
        leftIcon={chevron}
        style={toggleStyle}
        onPress={onToggle}
        onFocus={handleFocus}
        onBlur={handleBlur}
        accessibilityState={disclosureState}
        testID="swarm-envelope-original-toggle"
      >
        {t("message.envelope.originalMessage")}
      </Button>
      {expanded ? <SwarmEnvelopeOriginalText original={original} /> : null}
    </View>
  );
}

// The exact text the agent received, as a selectable monospace block.
export function SwarmEnvelopeOriginalText({ original }: { original: string }) {
  return (
    <Text selectable style={styles.original} testID="swarm-envelope-original">
      {original}
    </Text>
  );
}

const styles = StyleSheet.create((theme) => ({
  container: {
    gap: theme.spacing[2],
    padding: theme.spacing[3],
    alignSelf: "stretch",
    minWidth: 0,
  },
  originalDisclosure: {
    borderTopWidth: theme.borderWidth[1],
    borderTopColor: theme.colors.border,
    alignSelf: "stretch",
    minWidth: 0,
  },
  originalToggle: {
    justifyContent: "flex-start",
    borderWidth: 0,
    borderRadius: 0,
    paddingHorizontal: theme.spacing[3],
  },
  originalToggleFocused: {
    backgroundColor: theme.colors.interactionHighlight,
  },
  chevron: {},
  chevronExpanded: {
    transform: [{ rotate: "90deg" }],
  },
  original: {
    backgroundColor: theme.colors.surface2,
    padding: theme.spacing[3],
    color: theme.colors.foreground,
    fontSize: theme.fontSize.sm,
    lineHeight: 20,
    fontFamily: theme.fontFamily.mono,
    ...(isWeb ? { overflowWrap: "anywhere" as const } : {}),
  },
}));
