export type ID = string;
export type Point = { x: number; y: number };
export type Viewport = Point & { zoom: number };
export type Reference = {
  id: ID;
  boxId: ID;
  messageId: ID;
  text: string;
  title: string;
};
export type Attachment = {
  id: ID;
  name: string;
  size: number;
  type: string;
  dataUrl?: string;
};
export type RequestCard = {
  id: string;
  status: "pending" | "resolved" | "expired";
  error?: string;
} & (
  | {
      kind: "approval";
      title: string;
      description: string;
      command?: string;
      decision?: "allow-once" | "deny";
    }
  | {
      kind: "input";
      title: string;
      description?: string;
      fields: {
        id: string;
        label: string;
        description?: string;
        options?: { value: string; label: string }[];
        required?: boolean;
        multiline?: boolean;
      }[];
      answers?: Record<string, string>;
    }
);
export type Message = {
  id: ID;
  runId?: string;
  /** Original answer ID linking alternatives without replacing earlier content or IDs. */
  regenerationOf?: ID;
  role: "user" | "assistant" | "system";
  content: string;
  createdAt: number;
  status?: "streaming" | "error" | "stopped";
  references?: Reference[];
  attachments?: Attachment[];
  request?: RequestCard;
  activity?: {
    label: string;
    detail: string;
    status: "running" | "done" | "error";
  }[];
};
export type Source = {
  boxId: ID;
  messageId: ID;
  quote: string;
  /** Zero-based occurrence in the rendered message text, when selected in the UI. */
  occurrence?: number;
  context: "selection" | "history";
  history?: Message[];
};
export type Box = {
  id: ID;
  title: string;
  /** Awaiting the first submitted question; manual naming always clears this. */
  autoTitle?: boolean;
  parentId: ID | null;
  position: Point;
  spaceViewport?: Viewport;
  source?: Source;
  kind: "conversation" | "local";
  messages: Message[];
  draft: string;
  references: Reference[];
  attachments: Attachment[];
  model: string;
  context?: {
    instructions: string;
    includeSource: boolean;
    excludedMessageIds: ID[];
    historyLimit?: number;
    summary?: { text: string; throughMessageId: ID };
  };
  permission: "ask" | "workspace" | "full";
  archived: boolean;
  pinned: boolean;
  collapsed: boolean;
  status: "idle" | "running" | "error";
  createdAt: number;
  updatedAt: number;
  readPosition: number;
};
export type Workspace = {
  id: ID;
  title: string;
  boxes: Box[];
  viewport: Viewport;
  createdAt: number;
  navigation?: {
    activeBoxId: ID | null;
    mode: "canvas" | "focus";
    visits: Visit[];
  };
};
export type Visit = { boxId: ID; scrollTop: number };
export type AppData = {
  version: 1;
  workspaces: Workspace[];
  activeWorkspaceId: ID;
  activeBoxId: ID | null;
  mode: "canvas" | "focus";
  visits: Visit[];
  sidebarOpen: boolean;
  theme: "dark" | "light" | "system";
  reducedMotion: boolean;
};
export type HostCapabilities = {
  workbench?: boolean;
  models: { id: string; label: string }[];
  attachments: boolean;
  voice: boolean;
  permissionControl?: boolean;
  permissionLabel?: string;
  permissionDescription?: string;
  /** send accepts standalone task IDs without writing to an existing conversation. */
  isolatedTasks?: boolean;
};
/** Host presentation belongs to the mounted surface, never to persisted conversation semantics. */
export type UIPresentation = {
  mode: "standalone" | "embedded";
  theme?: "dark" | "light";
  fontFamily?: string;
  safeArea: Readonly<{
    top: number;
    right: number;
    bottom: number;
    left: number;
  }>;
  sidebar: "visible" | "hidden";
  reducedMotion?: boolean;
};
export type UIPresentationPatch = Omit<Partial<UIPresentation>, "safeArea"> & {
  safeArea?: Partial<UIPresentation["safeArea"]>;
};
export type HostEvent =
  | { type: "run"; id: string }
  | { type: "text"; text: string }
  | {
      type: "activity";
      label: string;
      detail: string;
      status: "running" | "done" | "error";
    }
  | { type: "request"; request: RequestCard }
  | { type: "error"; message: string }
  | { type: "done" };
export interface ConversationHost {
  label?: string;
  capabilities: HostCapabilities;
  /** Synchronous validation before committing a user message; throw to retain the draft. */
  validateInput?(box: Box, message: Message): void;
  send(
    input: { workspaceId: ID; box: Box; message: Message; signal: AbortSignal },
    emit: (event: HostEvent) => void,
  ): Promise<void>;
  respond?(
    requestId: string,
    response: {
      decision?: "allow-once" | "deny";
      answers?: Record<string, string>;
    },
    signal?: AbortSignal,
  ): Promise<void>;
}
declare global {
  interface Window {
    nonlinearHost?: ConversationHost;
  }
}
