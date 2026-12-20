import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import { createReportPlanTool } from './memoryToolSpecs';

export * from './memoryToolSpecs';
export const reportPlanTool = createReportPlanTool(() => useTaskExecutionStore.getState());
