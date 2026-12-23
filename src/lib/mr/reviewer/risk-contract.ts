import type { runHolisticEngineClusters } from "./holistic.js";
import type { ReviewableMrFile } from "./types.js";
import type { ReviewHunkItem } from "../types.js";

export interface RiskBudget {
  startedAt: number;
  deadlineAt: number;
  reviewUntil: number;
}

export interface RiskProgress extends RiskBudget {
  type: "risk_progress";
  phase: "initial" | "verify" | "synthesis";
  completed: number;
  total: number;
  engineId?: string;
  pending?: number;
}

export type RiskOptions = Parameters<typeof runHolisticEngineClusters>[0] & {
  riskBudget: RiskBudget;
};

export interface RiskAssessment {
  file: ReviewableMrFile;
  model: string;
  priority: "high" | "medium" | "low";
  summary: string;
  facts: string[];
  symbols: string[];
  findings: ReviewHunkItem[];
  /** Concrete questions for targeted verification. Empty for conclusive assessments. */
  questions: string[];
  excluded?: boolean;
}

export interface RiskEvidence {
  related(path: string): string[];
  record(assessment: RiskAssessment): void;
  forPaths(paths: string[]): unknown;
}

export interface RiskToolBudget {
  maxCalls: number;
  maxTurns: number;
  maxChars: number;
}
