import { vi } from 'vitest';
import { agentRegistry } from '@/core/agent/registry';
import { useDiscoveryStore } from '@/stores/discoveryStore';
import type { SubagentDefinition } from '@/types';

export function expert(name: string, extra: Partial<SubagentDefinition> = {}): SubagentDefinition {
  return { name, description: `Works as ${name}`, systemPrompt: '', roleId: `role-${name}`, filePath: `/home/.abu/agents/${name}/AGENT.md`, ...extra };
}

/** Makes `experts` the experts of this computer, until the mocks are restored. */
export function hireExperts(...experts: SubagentDefinition[]): void {
  vi.spyOn(agentRegistry, 'getAgent').mockImplementation(name => experts.find(agent => agent.name === name));
  vi.spyOn(agentRegistry, 'getAvailableAgents').mockReturnValue(experts);
  useDiscoveryStore.setState({ agents: experts, isLoading: false });
}
