import type { ReviewDecision } from "./types.js";

export class SessionApprovalStore {
  private readonly approvedExactActions = new Set<string>();
  private classifierModel?: string;
  private classifierDecisions = new Map<string, ReviewDecision>();
  private consecutiveDenials = 0;

  approveExact(actionHash: string): void {
    this.approvedExactActions.add(actionHash);
    this.recordNonDenial();
  }

  isExactApproved(actionHash: string): boolean {
    return this.approvedExactActions.has(actionHash);
  }

  decisionsFor(model: string): Map<string, ReviewDecision> {
    if (model !== this.classifierModel) {
      this.classifierModel = model;
      // In-flight reviews keep the old map and cannot populate the new cache.
      this.classifierDecisions = new Map();
    }
    return this.classifierDecisions;
  }

  recordDenial(): number {
    this.consecutiveDenials += 1;
    return this.consecutiveDenials;
  }

  recordNonDenial(): void {
    this.consecutiveDenials = 0;
  }

  clear(): void {
    this.approvedExactActions.clear();
    this.classifierDecisions = new Map();
    this.consecutiveDenials = 0;
  }
}
