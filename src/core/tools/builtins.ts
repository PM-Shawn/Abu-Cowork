// Path safety checks are now handled centrally in registry.ts executeAnyTool
import { preparePluginTool } from './definitions/pluginTools';
import { prepareAppTool } from './definitions/appTools';
import { toolRegistry } from './registry';
import type { ToolDefinition } from '@/types';

// --- File tools ---
import { readFileTool, writeFileTool, editFileTool, deleteFileTool, listDirectoryTool, searchFilesTool, findFilesTool, checkOpenDocumentTool } from './definitions/fileTools';
import { applyPatchTool } from './definitions/patchTools';

// --- Command tools ---
import { runCommandTool } from './definitions/commandTools';
import { backgroundCommandOutputTool, stopBackgroundCommandTool } from './definitions/backgroundCommandTools';

// --- Agent tools ---
// save_skill was deprecated in favor of skill_manage (Module E self-evolution).
// save_agent is kept — no equivalent agent_manage yet.
import { useSkillTool, delegateToAgentTool, readSkillFileTool, saveAgentTool, requestWorkspaceTool } from './definitions/agentTools';
import { saveTeamTool } from './definitions/teamTools';
export {
  clearAllSkillHooks,
  clearSkillHooksByConversation,
  clearSkillHooksByLoop,
} from './definitions/agentTools';

// --- Automation tools ---
import { manageScheduledTaskTool, manageTriggerTool, manageFileWatchTool } from './definitions/automationTools';

// --- Media tools ---
import { generateImageTool } from './definitions/mediaTools';
import { editImageTool } from './definitions/editImageTool';
import { processImageTool } from './definitions/processImageTool';

// --- Widget tools (inline visualization) ---
import { showWidgetTool, readMeTool } from './definitions/widgetTools';

// --- Web tools ---
import { webSearchTool, httpFetchTool } from './definitions/webTools';

// --- Memory tools ---
import { reportPlanTool, updateMemoryTool, logTaskCompletionTool } from './definitions/memoryTools';
import { manageGoalTool } from './definitions/goalTools';
import { recallTool, readMemoryTool } from './definitions/recallTool';
import { updateSoulTool } from './definitions/updateSoulTool';

// --- System tools ---
import { getSystemInfoTool, clipboardReadTool, clipboardWriteTool, systemNotifyTool, manageMCPServerTool } from './definitions/systemTools';

// --- Skill eval tools ---
import { testSkillTriggerTool, improveSkillDescriptionTool } from './definitions/skillEvalTools';
import { skillViewTool } from './definitions/skillViewTools';
import { skillManageTool } from './definitions/skillManageTool';

// --- Tool discovery ---
import { toolSearchTool } from './definitions/toolSearchTool';
import { capabilitySnapshotTool } from './definitions/capabilitySnapshotTool';

// --- Todo tools ---
import { createTodoTool } from './definitions/todoTools';

// --- Orchestration tools ---
import { runAgentBatchTool } from './definitions/orchestrationTools';

// --- Computer tools ---
import { askUserQuestionTool } from './definitions/askUserQuestionTool';
import { computerTool } from './definitions/computerTools';
export { setComputerUseBatchMode, setSkipAutoScreenshot } from './definitions/computerTools';

// --- IM outbound tools ---
import { sendFileTool } from './definitions/imTools';

// --- Deliverable tools ---
import { presentFilesTool } from './definitions/presentTools';

function registerBuiltinTool(
  tool: ToolDefinition,
  externalEffect: NonNullable<ToolDefinition['externalEffect']>,
  location: NonNullable<ToolDefinition['location']> = 'server',
): void {
  toolRegistry.register(Object.assign(tool, { externalEffect, location }));
}

export function registerBuiltinTools(): void {
  registerBuiltinTool(preparePluginTool, 'none');
  registerBuiltinTool(prepareAppTool, 'none');
  registerBuiltinTool(getSystemInfoTool, 'none');
  registerBuiltinTool(readFileTool, 'none');
  registerBuiltinTool(writeFileTool, 'none');
  registerBuiltinTool(editFileTool, 'none');
  // Registered beside edit_file; selectToolsForProfile offers one of the two
  // editing styles per model (apply_patch for the gpt family).
  registerBuiltinTool(applyPatchTool, 'none');
  registerBuiltinTool(deleteFileTool, 'none');
  registerBuiltinTool(listDirectoryTool, 'none');
  registerBuiltinTool(runCommandTool, 'none');
  registerBuiltinTool(backgroundCommandOutputTool, 'none');
  registerBuiltinTool(stopBackgroundCommandTool, 'none');
  registerBuiltinTool(searchFilesTool, 'none');
  registerBuiltinTool(findFilesTool, 'none');
  // Registered on every platform, like computerTool, rather than behind
  // isWindows() — registration runs at startup and must not depend on
  // initPlatform() having landed first. The description leads with "Windows
  // only" so a model on macOS drops it after one read.
  registerBuiltinTool(checkOpenDocumentTool, 'none', 'device');
  registerBuiltinTool(useSkillTool, 'none');
  registerBuiltinTool(readSkillFileTool, 'none');
  registerBuiltinTool(reportPlanTool, 'none');
  registerBuiltinTool(manageGoalTool, 'none');
  registerBuiltinTool(generateImageTool, 'none');
  registerBuiltinTool(editImageTool, 'none');
  registerBuiltinTool(processImageTool, 'none');
  registerBuiltinTool(showWidgetTool, 'none');
  registerBuiltinTool(readMeTool, 'none');
  registerBuiltinTool(httpFetchTool, 'always');
  registerBuiltinTool(webSearchTool, 'none');
  registerBuiltinTool(delegateToAgentTool, 'none');
  registerBuiltinTool(updateMemoryTool, 'none');
  registerBuiltinTool(updateSoulTool, 'none');
  registerBuiltinTool(recallTool, 'none');
  registerBuiltinTool(readMemoryTool, 'none');
  registerBuiltinTool(manageScheduledTaskTool, 'none');
  registerBuiltinTool(manageTriggerTool, 'none');
  registerBuiltinTool(saveAgentTool, 'none');
  registerBuiltinTool(saveTeamTool, 'none');
  registerBuiltinTool(logTaskCompletionTool, 'none');
  registerBuiltinTool(manageMCPServerTool, 'none');
  registerBuiltinTool(manageFileWatchTool, 'none');
  registerBuiltinTool(clipboardReadTool, 'none', 'device');
  registerBuiltinTool(clipboardWriteTool, 'none', 'device');
  registerBuiltinTool(systemNotifyTool, 'none', 'device');
  registerBuiltinTool(sendFileTool, 'always');
  registerBuiltinTool(presentFilesTool, 'none');
  registerBuiltinTool(computerTool, 'always', 'device');
  registerBuiltinTool(requestWorkspaceTool, 'none');
  registerBuiltinTool(askUserQuestionTool, 'none');
  registerBuiltinTool(testSkillTriggerTool, 'none');
  registerBuiltinTool(improveSkillDescriptionTool, 'none');
  registerBuiltinTool(skillViewTool, 'none');
  registerBuiltinTool(skillManageTool, 'none');
  registerBuiltinTool(toolSearchTool, 'none');
  registerBuiltinTool(capabilitySnapshotTool, 'none');
  // create_todo feeds the Inbox. Registered unconditionally; getAllTools()
  // filters it out of the per-request schema when the 'todos-inbox' Labs flag
  // is off, so toggling the flag takes effect without an app restart.
  registerBuiltinTool(createTodoTool, 'none');
  registerBuiltinTool(runAgentBatchTool, 'none');
}
