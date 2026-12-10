import type { ToolCall } from '@/types';
import type { SubagentTurnState } from './subagentContinuation';
import { ActiveToolResultAdmission } from './activeToolResultContent';
import { makeSubagentProgressToolCallId } from './subagentProgressIdentity';

/** Completed tool records survive context compaction and interrupted batches. */
export class SubagentPresentation {
  private readonly calls = new Map<string, ToolCall>();
  private readonly rich = new ActiveToolResultAdmission();

  constructor(restored: ToolCall[] = []) {
    for (const call of structuredClone(restored)) {
      if (this.calls.has(call.id)) throw new Error('Duplicate subagent presentation identity');
      this.calls.set(call.id, call);
      this.admit(call);
    }
  }

  private admit(call: ToolCall): void {
    const token = this.rich.admit(call.resultContent);
    call.resultContent = this.rich.get(token);
    this.rich.bindRelease(token, () => { delete call.resultContent; });
  }

  snapshot(turn?: SubagentTurnState): ToolCall[] {
    for (const input of turn?.calls ?? []) {
      const id = makeSubagentProgressToolCallId(turn!.assistantMessageId, input.id);
      let call = this.calls.get(id);
      const record = turn!.records[input.id];
      if (!call) {
        call = { id, name: input.name, input: structuredClone(record?.input ?? input.input) };
        this.calls.set(id, call);
      }
      if (call.result === undefined && record?.result) {
        call.input = structuredClone(record.input ?? input.input);
        call.result = record.result.result;
        call.isError = record.result.error;
        call.resultContent = structuredClone(record.result.resultContent);
        this.admit(call);
      }
    }
    return structuredClone([...this.calls.values()]);
  }
}
