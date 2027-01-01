import { useTaskExecutionStore } from '@/stores/taskExecutionStore';
import { useToastStore } from '@/stores/toastStore';
import { getI18n } from '@/i18n';
import { createReportPlanTool, createUpdateMemoryTool } from './memoryToolSpecs';

export * from './memoryToolSpecs';
export const updateMemoryTool = createUpdateMemoryTool(() => {
  useToastStore.getState().addToast({ type: 'error', title: getI18n().memory.deleteFailed });
});
export const reportPlanTool = createReportPlanTool(() => useTaskExecutionStore.getState());
