import { createContext, useContext, type ReactNode } from "react";
import type { MessagePayload } from "@/composer/types";

// A panel that shows an agent's chat on behalf of something else, such as a Swarm seat, sends the
// chat's messages to that owner and can put its own UI in and around the composer.
export interface AgentChatRoute {
  // Takes every send in place of the agent. The owner queues sends made during a running turn.
  submit: (payload: MessagePayload) => Promise<void>;
  placeholder?: string;
  // Rows on the composer's rail above its input, such as the owner's undelivered sends.
  aboveInput?: ReactNode;
  // Shown instead of the composer, for a chat that sends do not reach.
  composerReplacement?: ReactNode;
  // Where the composer keeps its unsent text and attachments, when the owner outlives the agent:
  // a draft typed to a Swarm seat stays through its handovers. Left out, the agent's own draft.
  draftKey?: string;
}

const AgentChatRouteContext = createContext<AgentChatRoute | null>(null);

export const AgentChatRouteProvider = AgentChatRouteContext.Provider;

export function useAgentChatRoute(): AgentChatRoute | null {
  return useContext(AgentChatRouteContext);
}

// Whether the chat is read-only for the person: its owner replaced the composer, so nothing here
// may act on the agent, Rewind included.
export function useAgentChatIsReadOnly(): boolean {
  return useContext(AgentChatRouteContext)?.composerReplacement != null;
}
