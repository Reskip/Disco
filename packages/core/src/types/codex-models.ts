import type { EffortLevel } from './session';

/** Metadata from the same Codex runtime that executes Disco conversations. */
export interface CodexModelOption {
  id: string;
  displayName: string;
  description?: string;
  hidden: boolean;
  isDefault: boolean;
  supportedReasoningEfforts?: EffortLevel[];
  defaultReasoningEffort?: EffortLevel;
  upgrade?: string;
}

export interface CodexModelCatalog {
  models: CodexModelOption[];
  default: string;
  /** A fallback is never evidence that a previously saved model was removed. */
  source: 'dynamic' | 'cached' | 'static';
  fetchedAt?: string;
}

export type BackgroundModelJob =
  | 'command'
  | 'title'
  | 'pricing'
  | 'memory'
  | 'wikiDecision'
  | 'wikiWriting'
  | 'widget';
export interface BackgroundModelPlan {
  models: string[];
  revision: string;
}
export interface BackgroundModelNotice {
  job: BackgroundModelJob;
  label: string;
  effort: string;
  revision: string;
  failed: string[];
  active: string | null;
  options: string[];
}
