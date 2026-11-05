import type { AppData, Message } from "./types";
import { compactVisits } from "./navigation";
import { validReplyLinks } from "./replies";

type RecordValue = Record<string, unknown>;
const object = (value: unknown): value is RecordValue =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string";
const number = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);
const id = (value: unknown): value is string =>
  text(value) && value.length > 0 && value.length < 500;
const member = (value: unknown, values: string[]) =>
  text(value) && values.includes(value);
const point = (value: unknown) =>
  object(value) && number(value.x) && number(value.y);
const reference = (value: unknown) =>
  object(value) &&
  id(value.id) &&
  id(value.boxId) &&
  id(value.messageId) &&
  text(value.title) &&
  text(value.text);
const attachment = (value: unknown) =>
  object(value) &&
  id(value.id) &&
  text(value.name) &&
  number(value.size) &&
  value.size >= 0 &&
  text(value.type) &&
  (value.dataUrl === undefined ||
    (text(value.dataUrl) && /^(data:|blob:)/.test(value.dataUrl)));
const arrayOf = (value: unknown, validate: (item: unknown) => boolean) =>
  Array.isArray(value) && value.every(validate);
const optionalText = (value: unknown) => value === undefined || text(value);
export const validRequest = (value: unknown) => {
  if (
    !object(value) ||
    !id(value.id) ||
    !member(value.status, ["pending", "resolved", "expired"]) ||
    !optionalText(value.error) ||
    !text(value.title)
  )
    return false;
  if (value.kind === "approval")
    return (
      text(value.description) &&
      optionalText(value.command) &&
      (value.decision === undefined ||
        member(value.decision, ["allow-once", "deny"]))
    );
  if (
    value.kind !== "input" ||
    !optionalText(value.description) ||
    !Array.isArray(value.fields) ||
    value.fields.length > 100
  )
    return false;
  if (
    !value.fields.every(
      (field) =>
        object(field) &&
        id(field.id) &&
        text(field.label) &&
        optionalText(field.description) &&
        (field.required === undefined || typeof field.required === "boolean") &&
        (field.multiline === undefined ||
          typeof field.multiline === "boolean") &&
        (field.options === undefined ||
          arrayOf(
            field.options,
            (option) =>
              object(option) && text(option.value) && text(option.label),
          )),
    )
  )
    return false;
  if (
    new Set(value.fields.map((field) => (field as RecordValue).id)).size !==
    value.fields.length
  )
    return false;
  return (
    value.answers === undefined ||
    (object(value.answers) && Object.values(value.answers).every(text))
  );
};
const source = (value: unknown) =>
  object(value) &&
  id(value.boxId) &&
  id(value.messageId) &&
  text(value.quote) &&
  (value.occurrence === undefined ||
    (number(value.occurrence) &&
      Number.isSafeInteger(value.occurrence) &&
      value.occurrence >= 0)) &&
  member(value.context, ["selection", "history"]) &&
  (value.history === undefined ||
    (arrayOf(value.history, message) &&
      validReplyLinks(value.history as Message[])));
const message = (value: unknown) =>
  object(value) &&
  id(value.id) &&
  member(value.role, ["user", "assistant", "system"]) &&
  (value.regenerationOf === undefined ||
    (id(value.regenerationOf) && value.role === "assistant")) &&
  (value.runId === undefined ||
    (id(value.runId) && value.role === "assistant")) &&
  text(value.content) &&
  number(value.createdAt) &&
  (value.status === undefined ||
    member(value.status, ["streaming", "error", "stopped"])) &&
  (value.references === undefined || arrayOf(value.references, reference)) &&
  (value.attachments === undefined || arrayOf(value.attachments, attachment)) &&
  (value.request === undefined || validRequest(value.request)) &&
  (value.activity === undefined ||
    arrayOf(
      value.activity,
      (item) =>
        object(item) &&
        text(item.label) &&
        text(item.detail) &&
        member(item.status, ["running", "done", "error"]),
    ));
const navigation = (value: unknown) =>
  object(value) &&
  (value.activeBoxId === null || id(value.activeBoxId)) &&
  member(value.mode, ["canvas", "focus"]) &&
  arrayOf(
    value.visits,
    (visit) =>
      object(visit) &&
      id(visit.boxId) &&
      number(visit.scrollTop) &&
      visit.scrollTop >= 0,
  );
const summary = (value: unknown, messages: Message[]) =>
  object(value) &&
  text(value.text) &&
  !!value.text.trim() &&
  id(value.throughMessageId) &&
  messages.some((message) => message.id === value.throughMessageId);
export const validContext = (value: unknown, messages: Message[]) =>
  value === undefined ||
  (object(value) &&
    text(value.instructions) &&
    typeof value.includeSource === "boolean" &&
    arrayOf(value.excludedMessageIds, id) &&
    (value.summary === undefined || summary(value.summary, messages)) &&
    (value.historyLimit === undefined ||
      (Number.isSafeInteger(value.historyLimit) &&
        Number(value.historyLimit) > 0 &&
        Number(value.historyLimit) <= 10000)));
const box = (value: unknown) =>
  object(value) &&
  id(value.id) &&
  text(value.title) &&
  (value.autoTitle === undefined || typeof value.autoTitle === "boolean") &&
  (value.parentId === null || id(value.parentId)) &&
  point(value.position) &&
  (value.spaceViewport === undefined ||
    (object(value.spaceViewport) &&
      point(value.spaceViewport) &&
      number(value.spaceViewport.zoom) &&
      value.spaceViewport.zoom >= 0.04 &&
      value.spaceViewport.zoom <= 6)) &&
  (value.source === undefined || source(value.source)) &&
  member(value.kind, ["conversation", "local"]) &&
  arrayOf(value.messages, message) &&
  text(value.draft) &&
  arrayOf(value.references, reference) &&
  arrayOf(value.attachments, attachment) &&
  text(value.model) &&
  validContext(value.context, value.messages as Message[]) &&
  member(value.permission, ["ask", "workspace", "full"]) &&
  typeof value.archived === "boolean" &&
  typeof value.pinned === "boolean" &&
  typeof value.collapsed === "boolean" &&
  member(value.status, ["idle", "running", "error"]) &&
  number(value.createdAt) &&
  number(value.updatedAt) &&
  number(value.readPosition) &&
  value.readPosition >= 0;

/** Import is an untrusted boundary. Validate the whole graph before replacing local work. */
export function validateData(
  input: unknown,
): { ok: true; data: AppData } | { ok: false; error: string } {
  try {
    // Work on JSON-safe copies, including extension properties, before trusting any field.
    input = JSON.parse(JSON.stringify(input));
  } catch {
    return {
      ok: false,
      error: "文件包含循环引用或无法保存的内容，原有数据未被修改。",
    };
  }
  if (!object(input) || input.version !== 1)
    return {
      ok: false,
      error: "工作区文件版本不受支持，请导入版本 1 的完整导出文件。",
    };
  if (
    !Array.isArray(input.workspaces) ||
    input.workspaces.length === 0 ||
    input.workspaces.length > 100
  )
    return { ok: false, error: "文件需要包含 1 至 100 个工作区。" };
  const workspaceIds = new Set<string>();
  const globalBoxIds = new Set<string>();
  for (const workspace of input.workspaces) {
    if (
      !object(workspace) ||
      !id(workspace.id) ||
      !text(workspace.title) ||
      !number(workspace.createdAt) ||
      !object(workspace.viewport) ||
      !point(workspace.viewport) ||
      !number(workspace.viewport.zoom) ||
      workspace.viewport.zoom < 0.04 ||
      workspace.viewport.zoom > 6 ||
      !arrayOf(workspace.boxes, box) ||
      (workspace.navigation !== undefined && !navigation(workspace.navigation))
    )
      return { ok: false, error: "工作区内容不完整，原有数据未被修改。" };
    if (workspaceIds.has(workspace.id))
      return { ok: false, error: "工作区 ID 重复，无法安全导入。" };
    workspaceIds.add(workspace.id);
    const boxes = workspace.boxes as RecordValue[];
    const byId = new Map<string, RecordValue>();
    for (const item of boxes) {
      if (globalBoxIds.has(item.id as string))
        return { ok: false, error: "讨论 ID 重复，无法安全导入。" };
      globalBoxIds.add(item.id as string);
      byId.set(item.id as string, item);
      const messageIds = (item.messages as RecordValue[]).map((msg) => msg.id);
      if (!validReplyLinks(item.messages as Message[]))
        return { ok: false, error: "回答版本关联无效，原有数据未被修改。" };
      if (new Set(messageIds).size !== messageIds.length)
        return { ok: false, error: "消息 ID 重复，无法安全导入。" };
    }
    for (const item of boxes) {
      const seen = new Set<unknown>([item.id]);
      let parent = item.parentId;
      while (parent !== null) {
        if (!byId.has(parent as string))
          return { ok: false, error: "有讨论指向不存在的容器。" };
        if (seen.has(parent))
          return { ok: false, error: "检测到箱子循环嵌套，无法导入。" };
        seen.add(parent);
        parent = byId.get(parent as string)!.parentId;
      }
    }
  }
  if (
    !id(input.activeWorkspaceId) ||
    !workspaceIds.has(input.activeWorkspaceId) ||
    !(input.activeBoxId === null || id(input.activeBoxId)) ||
    !member(input.mode, ["canvas", "focus"]) ||
    !arrayOf(
      input.visits,
      (visit) =>
        object(visit) &&
        id(visit.boxId) &&
        number(visit.scrollTop) &&
        visit.scrollTop >= 0,
    ) ||
    typeof input.sidebarOpen !== "boolean" ||
    !member(input.theme, ["dark", "light", "system"]) ||
    typeof input.reducedMotion !== "boolean"
  )
    return { ok: false, error: "文件的导航或偏好设置无效。" };
  const data = input as unknown as AppData;
  const current = data.workspaces.find(
    (workspace) => workspace.id === data.activeWorkspaceId,
  )!;
  const exists = (boxId: string) =>
    current.boxes.some((item) => item.id === boxId && !item.archived);
  if (data.activeBoxId && !exists(data.activeBoxId)) {
    data.activeBoxId = null;
    data.mode = "canvas";
  }
  data.visits = compactVisits(
    data.visits.filter((visit) => exists(visit.boxId)),
  );
  const normalizeMessage = (msg: Message) => {
    if (msg.status === "streaming") msg.status = "stopped";
    if (msg.request?.status === "pending") msg.request.status = "expired";
  };
  // Process state cannot survive a browser refresh. Keep partial text and mark it interrupted.
  for (const workspace of data.workspaces) {
    if (workspace.navigation) {
      const valid = (boxId: string) =>
        workspace.boxes.some((box) => box.id === boxId && !box.archived);
      workspace.navigation.visits = compactVisits(
        workspace.navigation.visits.filter((visit) => valid(visit.boxId)),
      );
      if (
        workspace.navigation.activeBoxId &&
        !valid(workspace.navigation.activeBoxId)
      )
        workspace.navigation = {
          activeBoxId: null,
          mode: "canvas",
          visits: [],
        };
    }
    for (const item of workspace.boxes) {
      if (item.status === "running") item.status = "idle";
      item.messages.forEach(normalizeMessage);
      item.source?.history?.forEach(normalizeMessage);
      for (const file of item.attachments)
        if (file.dataUrl?.startsWith("blob:")) delete file.dataUrl;
    }
  }
  return { ok: true, data };
}
