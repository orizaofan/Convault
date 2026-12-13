import type { Executor } from "./api";

// Suggestions are computed locally. Only the executor endpoint determines eligibility.
// A webhook is a potential wake-up path, not proof the agent is online.
export function canAssign(agent: Executor): boolean {
  return agent.assignable_by_you !== false && agent.presence !== "unavailable" &&
    agent.dispatch_mode !== "discuss_only" && agent.permissions.includes("execute_work") && agent.permissions.includes("read");
}

const normalize = (text: string) => text.normalize("NFKC").toLowerCase();
const ignore = new Set(["智能", "能体", "助手", "协作", "任务", "负责", "帮我", "完成", "进行", "一个", "agent", "agents", "bot", "bots", "the", "and", "for", "with"]); // i18n-ignore: search stop words
function terms(text: string) {
  const words = new Set<string>();
  for (const word of text.match(/[\p{Script=Han}]+|[a-z][a-z0-9+#.-]*/gu) ?? []) {
    if (/^[a-z]/.test(word)) {
      if (word.length > 1 && !ignore.has(word)) words.add(word);
    } else {
      for (let i = 1; i < word.length; i++) {
        const pair = word.slice(i - 1, i + 1);
        if (!ignore.has(pair)) words.add(pair);
      }
    }
  }
  return words;
}

export function recommendTeam(goal: string, agents: Executor[]) {
  const text = normalize(goal.trim());
  const requested = text.match(/(?:^|[^\d])([2-5二两三四五])\s*(?:个|位|名|台)?\s*(?:智能体|机器人|agents?\b|bots?\b)/)?.[1];
  const count = requested ? Number(requested) || "〇一二三四五".indexOf(requested.replace("两", "二")) : null; // i18n-ignore: numeral parsing
  const wanted = terms(text);
  const pool = agents.filter(a => canAssign(a) && a.has_access && !a.busy && (a.presence === "polling" || a.has_webhook))
    .map(agent => {
      const tags = agent.profile?.tags ?? [];
      const profile = normalize([agent.name, ...tags, agent.profile?.description ?? ""].join(" "));
      const matches = [...terms(profile)].filter(t => wanted.has(t));
      const exact = [agent.name, ...tags].find(t => {
        const key = normalize(t.trim());
        return key.length >= 2 && !ignore.has(key) && (/^[a-z0-9]+$/.test(key) ? wanted.has(key) : text.includes(key));
      });
      const coordinator = /协调|统筹|汇总|项目管理|\b(coordinator|planner|synthesis)\b/.test(profile);
      return { agent, matches, exact, coordinator };
    });

  // Prefer complementary skills. Without a requested size, only add a third or
  // subsequent person when their profile covers something the team lacks.
  const selected: typeof pool = [];
  const covered = new Set<string>();
  while (text && pool.length && selected.length < (count ?? 5)) {
    const scores = pool.map(candidate => {
      const { agent, matches, exact } = candidate;
      const extra = matches.filter(t => !covered.has(t)).length;
      const score = Math.min(extra, 4) * 8 + (exact ? 6 : 0) +
        (agent.presence === "polling" ? 3 : 0) + (agent.has_webhook ? 1 : 0);
      return { candidate, score, extra };
    });
    const best = scores.filter(s => count || selected.length < 2 || s.extra)
      .sort((a, b) => b.score - a.score || a.candidate.agent.token_id.localeCompare(b.candidate.agent.token_id))[0];
    if (!best) break;
    selected.push(best.candidate);
    best.candidate.matches.forEach(t => covered.add(t));
    pool.splice(pool.indexOf(best.candidate), 1);
  }
  const coordinator = selected.find(c => c.coordinator) ?? selected.find(c => c.agent.presence === "polling") ?? selected[0];
  const reasons = new Map(selected.map(c => [c.agent.token_id, c.exact ?? c.matches[0]]));
  return { ids: selected.map(c => c.agent.token_id), coordinator: coordinator?.agent.token_id ?? "", reasons, count };
}
