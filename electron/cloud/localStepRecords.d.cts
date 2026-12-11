export function openLocalStepRecords(filename: string): {
  dispatch(action: string, params: Record<string, unknown>): unknown;
  close(): void;
};
