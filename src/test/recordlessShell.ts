type Answers = Record<string, (request: Record<string, unknown>) => unknown>;

/** The main process of a computer that has asked the server nothing and keeps no message. */
export const NO_RECORDS: Answers = {
  'operations.list': () => [], 'operations.offers': () => [], 'operations.copies': () => [], 'operations.hadOther': () => false, 'operations.ran': () => false, 'operations.shown': () => ({ over: [], offered: false }), 'operations.forget': () => null,
  'inputs.list': () => [], 'inputs.owners': () => [], 'inputs.save': () => [],
};

/** `__ABU_SHELL__` with that main process. */
export const recordlessShell = () => ({
  cloud: async (action: string, request: Record<string, unknown> = {}) => {
    const answer = NO_RECORDS[action];
    if (!answer) throw new Error(`unexpected host action ${action}`);
    return { ok: true, value: answer(request) };
  },
});
