import AsyncStorage from "@react-native-async-storage/async-storage";
import { z } from "zod";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { createValidatedPersistStorage } from "@/storage/validated-persist-storage";

// What the person already dismissed in each seat's view, keyed by host and seat: the newest
// result they saw and the handover they closed. A newer result or handover shows again.
const seenSchema = z.object({
  results: z.record(z.string(), z.string()),
  handovers: z.record(z.string(), z.string()),
});
type Seen = z.infer<typeof seenSchema>;

interface SeatSeenStore extends Seen {
  seeResult: (seatKey: string, activityId: string) => void;
  seeHandover: (seatKey: string, handoverKey: string) => void;
}

export const useSeatSeen = create<SeatSeenStore>()(
  persist(
    (set) => ({
      results: {},
      handovers: {},
      seeResult: (seatKey, activityId) =>
        set((state) => ({ results: { ...state.results, [seatKey]: activityId } })),
      seeHandover: (seatKey, handoverKey) =>
        set((state) => ({ handovers: { ...state.handovers, [seatKey]: handoverKey } })),
    }),
    {
      name: "swarm-seat-seen",
      storage: createValidatedPersistStorage(AsyncStorage, seenSchema),
      partialize: ({ results, handovers }) => ({ results, handovers }),
    },
  ),
);

export function seatSeenKey(serverId: string, seatId: string): string {
  return `${serverId}:${seatId}`;
}

// The occupant each seat's view shows instead of the current one, keyed like the seen state. A
// link or notification to an agent selects it here; once the seat shows that agent is current,
// the entry clears, so a later handover does not leave the view on a past occupant. In memory
// only: a reload opens every seat on its current occupant.
interface SeatViewedStore {
  viewed: Record<string, string>;
  setViewed: (seatKey: string, agentId: string | null) => void;
  // Agents opened by link or notification before this client knew them, keyed by host and agent.
  // Once the agent turns out to hold a seat, its tab gives way to the seat's.
  awaiting: Record<string, true>;
  awaitSeat: (serverId: string, agentId: string) => void;
  settle: (agentKey: string) => void;
}

export function seatAgentKey(serverId: string, agentId: string): string {
  return `${serverId}:${agentId}`;
}

export const useSeatViewed = create<SeatViewedStore>()((set) => ({
  viewed: {},
  awaiting: {},
  awaitSeat: (serverId, agentId) =>
    set((state) => ({
      awaiting: { ...state.awaiting, [seatAgentKey(serverId, agentId)]: true },
    })),
  settle: (agentKey) =>
    set((state) => {
      if (!state.awaiting[agentKey]) return state;
      const { [agentKey]: _settled, ...awaiting } = state.awaiting;
      return { awaiting };
    }),
  setViewed: (seatKey, agentId) =>
    set((state) => {
      if ((state.viewed[seatKey] ?? null) === agentId) return state;
      const { [seatKey]: _previous, ...viewed } = state.viewed;
      return { viewed: agentId ? { ...viewed, [seatKey]: agentId } : viewed };
    }),
}));
