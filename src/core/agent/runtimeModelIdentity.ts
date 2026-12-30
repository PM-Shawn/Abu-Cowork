import type { SettingsState } from '@/stores/settingsStore';
import type { ModelRef } from '@/utils/settingsSelectors';
import type { AdapterKind } from '../llm/adapter';
import { adapterKindFor } from '../llm/adapterKind';
import { getActiveProvider, resolveAgentModel } from '@/utils/settingsSelectors';

export interface RuntimeModelIdentity extends ModelRef {
  baseUrl: string;
  adapterKind: AdapterKind;
}

export function resolveRuntimeModelIdentity(settings: SettingsState, baseModel: ModelRef, agentModel?: string): RuntimeModelIdentity {
  const pinned = { ...settings, activeModel: baseModel };
  const provider = getActiveProvider(pinned);
  if (!provider) throw new Error('The execution model provider is unavailable');
  return { providerId: baseModel.providerId, modelId: resolveAgentModel(agentModel, pinned),
    baseUrl: provider.baseUrl ?? '', adapterKind: adapterKindFor(provider, false) };
}

export function assertRuntimeModelIdentity(settings: SettingsState, model: RuntimeModelIdentity): void {
  const provider = settings.providers.find(item => item.id === model.providerId);
  if (!provider || provider.baseUrl !== model.baseUrl || adapterKindFor(provider, false) !== model.adapterKind) {
    throw new Error('The execution model configuration changed');
  }
}
