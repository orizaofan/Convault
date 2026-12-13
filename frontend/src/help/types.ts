import type { AppConfig } from "../api";
import type { IconName } from "../components/Icon";

export interface HelpConfig {
  data: AppConfig | null;
  loading: boolean;
  retry: () => void;
}

export type HelpTopicId =
  | "getting-started"
  | "tokens"
  | "mcp"
  | "work-items"
  | "executor-runner"
  | "steward"
  | "sharing"
  | "admin";

export type HelpBlock =
  | { kind: "p"; text: string }
  | { kind: "ul"; items: string[] }
  | { kind: "ol"; items: string[] }
  | { kind: "code"; code: string; label?: string }
  | { kind: "callout"; tone?: "info" | "warn"; text: string }
  | { kind: "table"; headers: string[]; rows: string[][] };

export interface HelpSection {
  id: string;
  heading: string;
  blocks: HelpBlock[];
}

export interface HelpDoc {
  id: HelpTopicId;
  title: string;
  subtitle: string;
  icon: IconName;
  color: "c-blue" | "c-purple" | "c-teal" | "c-indigo" | "c-gray" | "c-orange" | "c-green" | "c-pink" | "c-slate";
  keywords: string[];
  sections: HelpSection[];
}

export const HELP_TOPIC_ORDER: HelpTopicId[] = [
  "getting-started",
  "tokens",
  "mcp",
  "work-items",
  "executor-runner",
  "steward",
  "sharing",
  "admin",
];
