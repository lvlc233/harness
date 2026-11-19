export type WorkbenchDefinition = {
  id: string;
  name: string;
  main: "chat" | "files";
  side?: "inspector" | "files";
  bottom?: "terminal";
};

export const defaultWorkbenchDefinition = {
  id: "default-chat",
  name: "默认工作台",
  main: "chat",
  side: "inspector",
  bottom: "terminal",
} as const satisfies WorkbenchDefinition;

export const projectWorkbenchDefinition = {
  id: "project-chat",
  name: "项目对话",
  main: "chat",
  side: "files",
} as const satisfies WorkbenchDefinition;

export const WORKBENCH_DEFINITIONS = {
  [projectWorkbenchDefinition.id]: projectWorkbenchDefinition,
} as const;

export type WorkbenchDefinitionId = keyof typeof WORKBENCH_DEFINITIONS;

export type CreateWorkbench = {
  definitionId: WorkbenchDefinitionId;
  workspaceId: string;
  name: string;
};

export type WorkbenchInstance = CreateWorkbench & { id: string };
