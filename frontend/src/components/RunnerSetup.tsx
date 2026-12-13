import { ExecutorStatusInfo } from "../api";
import { tr } from "../i18n";
import HelpLink from "./HelpLink";

// The optional executor runner (agent/executor/, docs/executor-runner.md): full setup commands live
// in the in-app Help Center (#/help/executor-runner) so panels stay quiet.

/** Whether the executor's last report came from inside limits that cover its whole process tree. */
export function enforcementLine(st: ExecutorStatusInfo): string {
  const e = st.measurements.enforcement;
  if (!e || e.scope !== "process_tree") return tr("未强制进程级资源限制");
  const gb = (b?: number) => (b ? `${(b / 1024 ** 3).toFixed(1)} GB` : null);
  const parts = [gb(e.memory_max_bytes) && tr("内存 ≤ {v}", { v: gb(e.memory_max_bytes) }), e.cpu_quota_cores && tr("CPU ≤ {cpu_quota_cores} 核", { cpu_quota_cores: e.cpu_quota_cores }), e.tasks_max && tr("进程数 ≤ {tasks_max}", { tasks_max: e.tasks_max })].filter(Boolean);
  return tr("已强制：整组进程{v}{v2}。", { v: parts.length ? tr(" {v}", { v: parts.join(tr("、")) }) : "", v2: e.runner ? tr("（{runner}）", { runner: e.runner }) : "" });
}

export function RunnerSetup() {
  return (
    <div className="runner-setup small">
      <HelpLink topic="executor-runner" variant="link" label={tr("查看执行端定时运行配置指南 ↗")} />
    </div>
  );
}
