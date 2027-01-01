import type { ToolDefinition } from '../../../types';
import { computeCapabilitySnapshot } from '../capabilitySnapshot';
import { createCapabilitySnapshotTool } from './runtimeInfoSpecs';

export const capabilitySnapshotTool: ToolDefinition = createCapabilitySnapshotTool(computeCapabilitySnapshot);
