export interface TeamReader {
  get(id: string): { name: string; requirePlanApproval?: boolean } | undefined;
}

let reader: TeamReader | undefined;

export function getTeamReader(): TeamReader {
  if (!reader) throw new Error('TeamReader is not installed');
  return reader;
}

export function installTeamReader(impl: TeamReader): void {
  reader = impl;
}
