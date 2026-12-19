export {
  SidebarModelProvider,
  useSidebarDisplayModel,
  useSidebarEntriesMap,
  useSidebarListMeta,
  useSidebarModel,
  type SidebarDisplayModel,
  type SidebarEntriesStore,
  type SidebarListMeta,
  type SidebarModel,
} from "./model";
export { SidebarWorkspaceList, type SidebarWorkspaceListProps } from "./internal/sidebar-list";
export { SidebarWorkspaceSwitchProvider } from "./internal/sidebar-workspace-switch-context";
// Swarm fork: the Swarm sidebar draws a supervisor's seat with the workspace row it works in.
export {
  SidebarWorkspaceRow,
  type SidebarWorkspaceRowStandIn,
} from "./internal/sidebar-workspace-row";
export type { SidebarRowPlacement } from "./internal/types";
export { useSidebarWorkspaceEntry } from "./internal/model-provider";
