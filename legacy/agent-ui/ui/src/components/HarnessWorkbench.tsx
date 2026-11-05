import { useEffect, useRef, useState } from "react";
import {
  FolderClosed,
  FileText,
  RefreshCw,
  X,
  ArrowLeft,
  Play,
  Square,
} from "lucide-react";
import { harnessApi } from "../adapters/harness";
import { actions, useAppStore } from "../domain/store";
import { activeRun, type HarnessRun, type RunStatus } from "../domain/harness";
import type { Message, RequestCard } from "../domain/types";
import { projectPlan } from "../domain/task-plan";
import "./harness-workbench.css";

const labels: Record<RunStatus, string> = {
  queued: "排队中",
  running: "运行中",
  waiting: "等待你确认",
  completed: "已完成",
  failed: "失败",
  stopped: "已停止",
  interrupted: "服务重启后中断",
};
type RunSummary = Omit<HarnessRun, "prompt" | "events"> & {
  eventCount: number;
  pending: RequestCard[];
};
export function HarnessWorkbench({ onClose }: { onClose: () => void }) {
  const { workspace } = useAppStore();
  const [tab, setTab] = useState<"files" | "search" | "changes" | "runs">(
    "files",
  );
  const [root, setRoot] = useState("");
  const [projectLoading, setProjectLoading] = useState(true);
  const [directory, setDirectory] = useState("");
  const [tree, setTree] = useState<{
    path: string;
    entries: {
      name: string;
      path: string;
      directory: boolean;
      link: boolean;
    }[];
  }>({ path: "", entries: [] });
  const [file, setFile] = useState<{ path: string; text: string } | null>(null);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<
    { path: string; line: number; text: string }[]
  >([]);
  const [changes, setChanges] = useState<{ path: string; status: string }[]>(
    [],
  );
  const [runs, setRuns] = useState<RunSummary[]>([]);
  const [selected, setSelected] = useState("");
  const [loadedRun, setRun] = useState<HarnessRun | null>(null);
  const selectedRef = useRef(selected);
  selectedRef.current = selected;
  const run =
    loadedRun?.id === selected && loadedRun.workspaceId === workspace.id
      ? loadedRun
      : null;
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [continuation, setContinuation] = useState("");
  const [steering, setSteering] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const close = useRef<HTMLButtonElement>(null),
    operation = useRef<AbortController | null>(null);
  const parameter = `workspaceId=${encodeURIComponent(workspace.id)}`;
  const plan = projectPlan(run?.transcript);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    close.current?.focus();
    return () => {
      operation.current?.abort();
      previous?.isConnected && previous.focus({ preventScroll: true });
    };
  }, []);
  const request = async (action: (signal: AbortSignal) => Promise<void>) => {
    operation.current?.abort();
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError("");
    setNotice("");
    try {
      await action(controller.signal);
    } catch (cause) {
      if (!controller.signal.aborted)
        setError(cause instanceof Error ? cause.message : "请求失败。");
    } finally {
      if (operation.current === controller) setBusy(false);
    }
  };
  useEffect(() => {
    const controller = new AbortController();
    setProjectLoading(true);
    setRoot("");
    setDirectory("");
    setTree({ path: "", entries: [] });
    setQuery("");
    setFile(null);
    setSelected("");
    setRun(null);
    setMatches([]);
    setChanges([]);
    setError("");
    void Promise.all([
      harnessApi<{ path: string }>(`project?${parameter}`, {
        signal: controller.signal,
      }),
      harnessApi<typeof tree>(`tree?${parameter}`, {
        signal: controller.signal,
      }),
    ])
      .then(([p, t]) => {
        setRoot(p.path);
        setDirectory(p.path);
        setTree(t);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setProjectLoading(false);
      });
    return () => {
      controller.abort();
      operation.current?.abort();
    };
  }, [workspace.id]);
  useEffect(() => {
    const controller = new AbortController();
    const poll = async () => {
      try {
        const list = await harnessApi<RunSummary[]>(`runs?${parameter}`, {
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setRuns(list);
      } catch (e) {
        if (!controller.signal.aborted)
          setError(e instanceof Error ? e.message : "无法读取运行。");
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 2000);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [workspace.id]);
  useEffect(() => {
    setRun(null);
    if (!selected) {
      setRun(null);
      return;
    }
    const controller = new AbortController();
    const poll = async () => {
      try {
        const value = await harnessApi<HarnessRun>(`runs/${selected}`, {
          signal: controller.signal,
        });
        if (!controller.signal.aborted) setRun(value);
      } catch (e) {
        if (!controller.signal.aborted)
          setError(e instanceof Error ? e.message : "无法读取记录。");
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 1500);
    return () => {
      controller.abort();
      clearInterval(timer);
    };
  }, [selected]);
  const browse = (path = "") =>
    request(async (signal) => {
      setTree(
        await harnessApi(`tree?${parameter}&path=${encodeURIComponent(path)}`, {
          signal,
        }),
      );
      setFile(null);
    });
  const read = (path: string) =>
    request(async (signal) => {
      setFile(
        await harnessApi(`file?${parameter}&path=${encodeURIComponent(path)}`, {
          signal,
        }),
      );
    });
  const pending = new Map<string, RequestCard>();
  for (const row of run?.events ?? [])
    if (row.event.type === "request")
      pending.set(row.event.request.id, row.event.request);
  const respond = (card: RequestCard, decision?: "allow-once" | "deny") =>
    request(async (signal) => {
      await harnessApi(`runs/${selected}/respond`, {
        method: "POST",
        body: JSON.stringify({
          requestId: card.id,
          response: decision ? { decision } : { answers },
        }),
        signal,
      });
      const refreshed = await harnessApi<HarnessRun>(`runs/${selected}`, {
        signal,
      });
      if (!signal.aborted && selectedRef.current === selected)
        setRun(refreshed);
      setNotice("已提交到真实执行内核。");
    });
  const sync = () => {
    if (!run || run.workspaceId !== workspace.id || activeRun(run.status))
      return;
    const box = workspace.boxes.find((b) => b.id === run.boxId);
    if (!box) {
      setError("原会话已删除，运行记录仍保留。");
      return;
    }
    let content = "";
    const activity = new Map<
      string,
      NonNullable<Message["activity"]>[number]
    >();
    for (const row of run.events) {
      const e = row.event;
      if (e.type === "text") content += e.text;
      if (e.type === "activity")
        activity.set(e.label, {
          label: e.label,
          detail: e.detail,
          status: e.status === "running" ? "error" : e.status,
        });
    }
    const patch = {
      content,
      runId: run.id,
      activity: [...activity.values()],
      status: (run.status === "completed"
        ? undefined
        : run.status === "stopped"
          ? "stopped"
          : "error") as Message["status"],
    };
    const original = box.messages.find((m) => m.runId === run.id);
    if (original) actions.updateMessage(box.id, original.id, patch);
    else
      actions.addMessage(box.id, {
        id: `run-result-${run.id}`,
        role: "assistant",
        createdAt: run.createdAt,
        ...patch,
      });
    const settled = new Map<string, RequestCard>();
    for (const row of run.events)
      if (row.event.type === "request")
        settled.set(row.event.request.id, row.event.request);
    for (const item of box.messages)
      if (item.request && settled.has(item.request.id))
        actions.updateMessage(box.id, item.id, {
          request: settled.get(item.request.id),
        });
    setNotice("已同步到原会话，未重新执行任何操作。");
  };
  return (
    <aside
      className="harness-workbench"
      aria-label="项目与运行"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.stopPropagation();
          onClose();
        }
      }}
    >
      <header>
        <strong>项目与运行</strong>
        <button ref={close} aria-label="关闭项目与运行" onClick={onClose}>
          <X size={17} />
        </button>
      </header>
      <form
        className="harness-project"
        onSubmit={(e) => {
          e.preventDefault();
          void request(async (signal) => {
            const p = await harnessApi<{ path: string }>(
              `project?${parameter}`,
              {
                method: "PUT",
                body: JSON.stringify({ path: directory }),
                signal,
              },
            );
            setRoot(p.path);
            setDirectory(p.path);
            setFile(null);
            setMatches([]);
            setChanges([]);
            setQuery("");
            setTree(await harnessApi(`tree?${parameter}`, { signal }));
            setNotice("已切换真实项目目录。");
          });
        }}
      >
        <label htmlFor="harness-project-path">当前工作区的本地项目</label>
        <div>
          <input
            id="harness-project-path"
            disabled={projectLoading || busy}
            value={directory}
            onChange={(e) => setDirectory(e.target.value)}
            placeholder="本地文件夹绝对路径"
          />
          <button
            disabled={
              projectLoading || busy || !directory.trim() || directory === root
            }
          >
            打开
          </button>
        </div>
        <small>{root || "正在读取项目…"}</small>
      </form>
      <nav aria-label="项目面板栏目">
        {(
          [
            ["files", "文件"],
            ["search", "搜索"],
            ["changes", "变更"],
            ["runs", "运行"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            aria-pressed={tab === id}
            onClick={() => {
              setTab(id);
              setFile(null);
              if (id === "changes")
                void request(async (signal) => {
                  const value = await harnessApi<{ entries: typeof changes }>(
                    `changes?${parameter}`,
                    { signal },
                  );
                  setChanges(value.entries);
                });
            }}
          >
            {label}
            {id === "runs" && runs.some((r) => activeRun(r.status))
              ? ` ${runs.filter((r) => activeRun(r.status)).length}`
              : ""}
          </button>
        ))}
      </nav>
      <div className="harness-feedback" aria-live="polite">
        {busy && <p role="status">正在处理…</p>}
        {error && <p role="alert">{error}</p>}
        {notice && <p>{notice}</p>}
      </div>
      <div className="harness-body">
        {tab === "files" && (
          <>
            <div className="harness-row">
              <span>{tree.path || "项目根目录"}</span>
              <button
                title="刷新文件"
                aria-label="刷新文件"
                onClick={() => void browse(tree.path)}
              >
                <RefreshCw size={15} />
              </button>
              {tree.path && (
                <button
                  onClick={() =>
                    void browse(tree.path.replace(/[/\\]?[^/\\]+$/, ""))
                  }
                >
                  <ArrowLeft size={15} />
                  上层
                </button>
              )}
            </div>
            <div className="harness-file-list">
              {tree.entries.map((entry) => (
                <button
                  key={entry.path}
                  onClick={() =>
                    void (entry.directory
                      ? browse(entry.path)
                      : read(entry.path))
                  }
                >
                  {entry.directory ? (
                    <FolderClosed size={16} />
                  ) : (
                    <FileText size={16} />
                  )}
                  <span>{entry.name}</span>
                  {entry.link && <small>链接</small>}
                </button>
              ))}
              {!tree.entries.length && <p>文件夹为空。</p>}
            </div>
          </>
        )}
        {tab === "search" && (
          <>
            <form
              className="harness-search"
              onSubmit={(e) => {
                e.preventDefault();
                void request(async (signal) =>
                  setMatches(
                    await harnessApi(
                      `search?${parameter}&q=${encodeURIComponent(query)}`,
                      { signal },
                    ),
                  ),
                );
              }}
            >
              <label htmlFor="harness-search-query">搜索项目文件内容</label>
              <div>
                <input
                  id="harness-search-query"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                />
                <button disabled={!query.trim() || busy}>搜索</button>
              </div>
            </form>
            {matches.map((m, i) => (
              <button
                className="harness-result"
                key={i}
                onClick={() => void read(m.path)}
              >
                <strong>
                  {m.path}:{m.line}
                </strong>
                <span>{m.text}</span>
              </button>
            ))}
          </>
        )}
        {tab === "changes" && (
          <>
            <div className="harness-row">
              <span>{changes.length} 个真实Git变更</span>
              <button
                aria-label="刷新变更"
                onClick={() =>
                  void request(async (signal) => {
                    setChanges(
                      (
                        await harnessApi<{ entries: typeof changes }>(
                          `changes?${parameter}`,
                          { signal },
                        )
                      ).entries,
                    );
                  })
                }
              >
                <RefreshCw size={15} />
              </button>
            </div>
            {changes.map((c) => (
              <button
                className="harness-result"
                key={c.path}
                onClick={() =>
                  void request(async (signal) => {
                    const d = await harnessApi<{ text: string }>(
                      `changes?${parameter}&path=${encodeURIComponent(c.path)}`,
                      { signal },
                    );
                    setFile({
                      path: c.path,
                      text:
                        d.text ||
                        "此文件尚无可显示的已跟踪差异。可在文件栏目查看新文件。",
                    });
                  })
                }
              >
                <strong>
                  {c.status} · {c.path}
                </strong>
              </button>
            ))}
            {!changes.length && <p>没有已列出的变更；点击刷新核对。</p>}
          </>
        )}
        {file && (
          <section className="harness-preview">
            <div className="harness-row">
              <strong>{file.path}</strong>
              <button aria-label="关闭文件预览" onClick={() => setFile(null)}>
                <X size={15} />
              </button>
            </div>
            <pre tabIndex={0}>{file.text}</pre>
          </section>
        )}
        {tab === "runs" && (
          <>
            <p className="harness-note">
              刷新或关闭页面不会停止后台运行。服务重启后中断的任务需明确重试，已发生的修改不会自动重放。
            </p>
            {runs.map((r) => (
              <button
                className="harness-result"
                key={r.id}
                aria-pressed={selected === r.id}
                onClick={() => {
                  setSelected(r.id);
                  setAnswers({});
                }}
              >
                <strong>
                  {workspace.boxes.find((b) => b.id === r.boxId)?.title ??
                    "原会话已删除"}
                </strong>
                <span>
                  {labels[selected === r.id && run ? run.status : r.status]} ·{" "}
                  {new Date(r.createdAt).toLocaleString()} · {r.eventCount}{" "}
                  条事件
                </span>
              </button>
            ))}
            {!runs.length && <p>还没有运行记录。从输入器发送任务即可开始。</p>}
            {run && (
              <section className="harness-run-detail">
                <h3>{labels[run.status]}</h3>
                {plan.version > 0 && (
                  <section className="harness-plan" aria-label="任务计划">
                    <strong>任务计划</strong>
                    <p className="harness-note">
                      步骤状态由 Agent 更新，完成标记需结合实际结果核对。
                    </p>
                    {plan.explanation && <p>{plan.explanation}</p>}
                    <ol>
                      {plan.steps.map((item, index) => (
                        <li key={index} data-status={item.status}>
                          <span>
                            {
                              {
                                pending: "待办",
                                in_progress: "进行中",
                                completed: "已完成",
                              }[item.status]
                            }
                          </span>
                          <span>{item.step}</span>
                        </li>
                      ))}
                    </ol>
                    {!plan.steps.length && (
                      <p className="harness-note">计划已清空。</p>
                    )}
                  </section>
                )}
                <p>{run.cwd}</p>
                <code>{run.id}</code>
                <div className="harness-row">
                  {activeRun(run.status) ? (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void request(async () => {
                          await harnessApi(`runs/${run.id}/cancel`, {
                            method: "POST",
                            body: "{}",
                          });
                          setNotice("已请求停止本轮运行。");
                        })
                      }
                    >
                      <Square size={14} />
                      停止运行
                    </button>
                  ) : (
                    <button onClick={sync}>
                      <Play size={14} />
                      同步结果到原会话
                    </button>
                  )}
                  {!activeRun(run.status) && (
                    <button
                      disabled={busy}
                      onClick={() =>
                        void request(async (signal) => {
                          const next = await harnessApi<{ id: string }>(
                            `runs/${run.id}/retry`,
                            { method: "POST", body: "{}", signal },
                          );
                          setSelected(next.id);
                          setNotice("已按原输入新建运行；原运行记录保留。");
                        })
                      }
                    >
                      按原输入新建运行
                    </button>
                  )}
                </div>
                {activeRun(run.status) &&
                  run.status !== "queued" &&
                  run.capabilities?.steering && (
                    <form
                      className="harness-continuation"
                      onSubmit={(event) => {
                        event.preventDefault();
                        void request(async (signal) => {
                          await harnessApi(`runs/${run.id}/steer`, {
                            method: "POST",
                            body: JSON.stringify({ prompt: steering }),
                            signal,
                          });
                          setSteering("");
                          setNotice(
                            "补充指令已排队，将在下一次推理前生效；请继续处理尚待确认的请求。",
                          );
                        });
                      }}
                    >
                      <label htmlFor="harness-steering">补充指令</label>
                      <input
                        id="harness-steering"
                        value={steering}
                        onChange={(event) => setSteering(event.target.value)}
                        placeholder="补充信息或调整方向"
                      />
                      <button type="submit" disabled={busy || !steering.trim()}>
                        发送补充指令
                      </button>
                    </form>
                  )}
                {!activeRun(run.status) && !!run.transcript?.length && (
                  <form
                    className="harness-continuation"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void request(async (signal) => {
                        const next = await harnessApi<{ id: string }>(
                          `runs/${run.id}/resume`,
                          {
                            method: "POST",
                            body: JSON.stringify({ prompt: continuation }),
                            signal,
                          },
                        );
                        setSelected(next.id);
                        setContinuation("");
                        setNotice(
                          "已保留原上下文并新建续接运行；历史操作不会自动重放。",
                        );
                      });
                    }}
                  >
                    <label htmlFor="harness-continuation">续接指令</label>
                    <input
                      id="harness-continuation"
                      value={continuation}
                      onChange={(event) => setContinuation(event.target.value)}
                      placeholder="说明接下来要做什么"
                    />
                    <button
                      type="submit"
                      disabled={busy || !continuation.trim()}
                    >
                      从上下文续接
                    </button>
                  </form>
                )}
                <button
                  onClick={() => {
                    const url = URL.createObjectURL(
                      new Blob([JSON.stringify(run, null, 2)], {
                        type: "application/json",
                      }),
                    );
                    const link = document.createElement("a");
                    link.href = url;
                    link.download = `harness-run-${run.id}.json`;
                    link.click();
                    setTimeout(() => URL.revokeObjectURL(url), 1000);
                  }}
                >
                  导出原始运行记录
                </button>
                <details>
                  <summary>查看本次提交的输入快照</summary>
                  <pre>{run.prompt}</pre>
                </details>
                {[...pending.values()]
                  .filter(
                    (r) => r.status === "pending" && activeRun(run.status),
                  )
                  .map((card) => (
                    <section key={card.id} className="harness-request">
                      <h4>{card.title}</h4>
                      {card.kind === "approval" ? (
                        <>
                          <p>{card.description}</p>
                          {card.command && <pre>{card.command}</pre>}
                          <div className="harness-row">
                            <button
                              disabled={busy}
                              onClick={() => void respond(card, "deny")}
                            >
                              拒绝
                            </button>
                            <button
                              disabled={busy}
                              onClick={() => void respond(card, "allow-once")}
                            >
                              仅允许这一次
                            </button>
                          </div>
                        </>
                      ) : (
                        <form
                          onSubmit={(e) => {
                            e.preventDefault();
                            void respond(card);
                          }}
                        >
                          {card.fields.map((f) => (
                            <label key={f.id}>
                              {f.label}
                              <input
                                required={f.required}
                                value={answers[f.id] ?? ""}
                                onChange={(e) =>
                                  setAnswers((v) => ({
                                    ...v,
                                    [f.id]: e.target.value,
                                  }))
                                }
                              />
                              {f.description && <small>{f.description}</small>}
                            </label>
                          ))}
                          <button disabled={busy}>提交回答</button>
                        </form>
                      )}
                    </section>
                  ))}
                {run.events.map((row) => (
                  <div key={row.seq} className="harness-event">
                    {row.event.type === "text" ? (
                      <p>{row.event.text}</p>
                    ) : row.event.type === "activity" ? (
                      <details>
                        <summary>
                          {row.event.label} ·{" "}
                          {row.event.status === "running" &&
                          !activeRun(run.status)
                            ? "已启动（历史事件）"
                            : row.event.status}
                        </summary>
                        <pre>{row.event.detail}</pre>
                      </details>
                    ) : row.event.type === "error" ? (
                      <p role="alert">{row.event.message}</p>
                    ) : null}
                  </div>
                ))}
              </section>
            )}
          </>
        )}
      </div>
    </aside>
  );
}
