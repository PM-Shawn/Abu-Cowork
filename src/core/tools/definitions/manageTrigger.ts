import type { ToolDefinition } from '../../../types';
import type { DebounceConfig, Trigger, TriggerAction, TriggerFilter, TriggerSource } from '../../../types/trigger';
import { TOOL_NAMES } from '../toolNames';
import { getI18n, format } from '../../../i18n';
import { automationTime, type AutomationPort } from './manageScheduledTask';

export type TriggerDraft = Pick<Trigger, 'name' | 'description' | 'source' | 'filter' | 'action' | 'debounce'>;

export interface TriggerPort extends AutomationPort<Trigger, TriggerDraft> {
  /** The request address of an HTTP trigger; null where the address holds a secret and only the automation page shows it. */
  httpEndpoint(id: string): string | null;
}

export function createManageTriggerTool(port: TriggerPort): ToolDefinition {
  return {
    name: TOOL_NAMES.MANAGE_TRIGGER,
    description: 'Create, list, update, delete, pause, or resume triggers (event-driven automation tasks). Use when the user needs to listen for external events and respond automatically.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['create', 'list', 'update', 'delete', 'pause', 'resume'],
          description: 'Operation type',
        },
        name: { type: 'string', description: 'Trigger name (used for create/update)' },
        description: { type: 'string', description: 'Trigger description (optional)' },
        prompt: { type: 'string', description: 'Instruction to execute on trigger. Use $EVENT_DATA to reference event data (used for create/update)' },
        skill_name: { type: 'string', description: 'Skill name to bind (optional, e.g. alert-sop)' },
        workspace_path: { type: 'string', description: 'Workspace path (optional)' },
        filter_type: {
          type: 'string',
          enum: ['always', 'keyword', 'regex'],
          description: 'Filter mode (default: always)',
        },
        filter_keywords: {
          type: 'array',
          items: { type: 'string' },
          description: 'Keyword list (used when filter_type=keyword)',
        },
        filter_pattern: { type: 'string', description: 'Regular expression (used when filter_type=regex)' },
        filter_field: { type: 'string', description: 'Which field in the event data to match against (optional, defaults to the entire JSON)' },
        source_type: {
          type: 'string',
          enum: ['http', 'file', 'cron'],
          description: 'Trigger source type (default: http). file=file watcher, cron=polling',
        },
        source_path: { type: 'string', description: 'File or directory path to watch (required when source_type=file)' },
        source_events: {
          type: 'array',
          items: { type: 'string', enum: ['create', 'modify', 'delete'] },
          description: 'File event types to listen for (used when source_type=file, default: ["create"])',
        },
        source_pattern: { type: 'string', description: 'Filename glob filter (optional when source_type=file, e.g. "*.pdf")' },
        source_interval: { type: 'number', description: 'Polling interval in seconds (required when source_type=cron, minimum 10)' },
        debounce_enabled: { type: 'boolean', description: 'Whether to enable debounce (default: true)' },
        debounce_seconds: { type: 'number', description: 'Debounce time window in seconds (default: 300)' },
        // allowed_commands / allowed_paths / allowed_tools are deliberately NOT
        // exposed. A trigger's capability tier is already model-locked, but a
        // legacy `custom` trigger's allowlist IS its ceiling: buildTriggerRun-
        // PermissionCeiling() reads action.permissions verbatim, so letting the
        // model rewrite those three fields let it widen its own unattended
        // ceiling from e.g. {allowedTools:['read_file']} to ['*'] without ever
        // touching `capability`. Host-owned means host-owned. This version has
        // no UI editor; changes require an administrator or manual config edit.
        trigger_id: { type: 'string', description: 'Trigger ID (required for update/delete/pause/resume)' },
        status_filter: {
          type: 'string',
          enum: ['active', 'paused', 'all'],
          description: 'List filter (used with list action, default: all)',
        },
      },
      required: ['action'],
    },
    execute: async (input) => {
      const action = input.action as string;
      const triggers = await port.list();
      const tr = getI18n().toolResult;
      const t = tr.automation;

      switch (action) {
        case 'create': {
          const name = input.name as string | undefined;
          const prompt = input.prompt as string | undefined;

          if (!name) return t.errMissingTriggerName;
          if (!prompt) return t.errMissingPrompt;

          // Duplicate name check
          const duplicate = triggers.find((trig) => trig.name === name && trig.status === 'active');
          if (duplicate) {
            return format(t.errDuplicateTrigger, { name, id: duplicate.id });
          }

          // Build filter
          const filterType = (input.filter_type as string) || 'always';
          const filter: TriggerFilter = {
            type: filterType as TriggerFilter['type'],
            keywords: input.filter_keywords as string[] | undefined,
            pattern: input.filter_pattern as string | undefined,
            field: input.filter_field as string | undefined,
          };

          // Build action without a model-controlled capability. New triggers
          // therefore take the safest default in triggerPermission.ts.
          const triggerAction: TriggerAction = {
            prompt,
            skillName: input.skill_name as string | undefined,
            workspacePath: input.workspace_path as string | undefined,
          };

          // Build debounce
          const debounce: DebounceConfig = {
            enabled: (input.debounce_enabled as boolean) ?? true,
            windowSeconds: (input.debounce_seconds as number) ?? 300,
          };

          // Build source based on source_type
          const sourceType = (input.source_type as string) || 'http';
          let source: TriggerSource;

          if (sourceType === 'file') {
            const sourcePath = input.source_path as string | undefined;
            if (!sourcePath) return t.errFileNeedsPath;
            const sourceEvents = (input.source_events as string[] | undefined) ?? ['create'];
            source = {
              type: 'file',
              path: sourcePath,
              events: sourceEvents as ('create' | 'modify' | 'delete')[],
              pattern: input.source_pattern as string | undefined,
            };
          } else if (sourceType === 'cron') {
            const interval = input.source_interval as number | undefined;
            if (!interval || interval < 10) return t.errCronNeedsInterval;
            source = { type: 'cron', intervalSeconds: interval };
          } else {
            source = { type: 'http' };
          }

          const refusal = await port.prepareFolders({
            workspacePath: triggerAction.workspacePath,
            watchedPath: source.type === 'file' ? source.path : undefined,
          });
          if (refusal !== null) return refusal;
          const outcome = await port.create({
            name,
            description: input.description as string | undefined,
            source,
            filter,
            action: triggerAction,
            debounce,
          });
          if ('refused' in outcome) return outcome.refused;
          const triggerId = outcome.saved.id;

          // Build response based on source type
          const typeLabel = sourceType === 'file' ? t.sourceFile : sourceType === 'cron' ? t.sourceCron : 'HTTP';
          const resultLines = [
            format(t.triggerCreatedHeader, { name }),
            `ID: ${triggerId}`,
            format(t.triggerTypeLine, { type: typeLabel }),
          ];

          if (source.type === 'file') {
            resultLines.push(
              format(t.watchPathLine, { path: source.path }),
              format(t.watchEventsLine, { events: source.events.join(', ') }),
              source.pattern ? format(t.fileFilterLine, { pattern: source.pattern }) : '',
            );
          } else if (source.type === 'cron') {
            resultLines.push(format(t.pollIntervalLine, { seconds: source.intervalSeconds }));
          } else {
            const endpoint = port.httpEndpoint(triggerId);
            resultLines.push(...(endpoint === null ? [t.httpEndpointOnPage] : [
              format(t.httpEndpointLine, { endpoint }),
              '',
              t.externalTriggerCmd,
              `curl -X POST ${endpoint} \\`,
              `  -H "Content-Type: application/json" \\`,
              `  -d '{"data": {"content": "${t.sampleMessage}"}}'`,
            ]));
          }

          const capLabel = {
            read_tools: t.capReadTools,
            safe_tools: t.capSafeTools,
            full: t.capFull,
            custom: t.capCustom,
          }[triggerAction.capability ?? 'read_tools'] ?? t.capReadTools;

          resultLines.push(
            format(t.capLevelLine, { label: capLabel }),
            t.triggerCapabilityUiNotice,
            format(t.filterLine, { filter: `${filterType}${filter.keywords ? ` [${filter.keywords.join(', ')}]` : ''}` }),
            format(t.debounceLine, { value: debounce.enabled ? format(t.debounceSeconds, { seconds: debounce.windowSeconds }) : t.debounceOff }),
          );

          if (triggerAction.capability === 'custom' && triggerAction.permissions) {
            const p = triggerAction.permissions;
            if (p.allowedCommands?.length) resultLines.push(format(t.allowCommandsLine, { list: p.allowedCommands.join(', ') }));
            if (p.allowedPaths?.length) resultLines.push(format(t.allowPathsLine, { list: p.allowedPaths.join(', ') }));
            if (p.allowedTools?.length) resultLines.push(format(t.allowToolsLine, { list: p.allowedTools.join(', ') }));
          }

          return resultLines.filter(Boolean).join('\n');
        }

        case 'list': {
          const filter = (input.status_filter as string) || 'all';
          const filtered = filter === 'all'
            ? triggers
            : triggers.filter((trig) => trig.status === filter);

          if (filtered.length === 0) {
            return filter === 'all'
              ? t.triggerListEmptyAll
              : format(t.triggerListEmptyFiltered, { status: filter === 'active' ? tr.statusActive : tr.statusPaused });
          }

          const lines = filtered.map((trig) => {
            const lastRun = trig.lastTriggeredAt
              ? automationTime(trig.lastTriggeredAt, port.timeZoneOf?.(trig))
              : tr.valueNever;
            const endpoint = port.httpEndpoint(trig.id);
            const sourceLabel =
              trig.source.type === 'file' ? format(t.triggerSourceFileLabel, { path: trig.source.path }) :
              trig.source.type === 'cron' ? format(t.triggerSourceCronLabel, { seconds: trig.source.intervalSeconds }) :
              endpoint === null ? t.httpEndpointOnPage : format(t.triggerSourceHttpLabel, { endpoint });
            return format(t.triggerListItem, {
              icon: trig.status === 'active' ? '✅' : '⏸️',
              name: trig.name,
              id: trig.id,
              source: sourceLabel,
              filterType: trig.filter.type,
              lastRun,
              runs: trig.totalRuns,
            });
          });

          return format(t.triggerListHeader, { count: filtered.length, lines: lines.join('\n') });
        }

        case 'update': {
          const triggerId = input.trigger_id as string | undefined;
          if (!triggerId) return t.errMissingTriggerId;

          const existing = triggers.find((trig) => trig.id === triggerId);
          if (!existing) return format(t.errTriggerNotFound, { id: triggerId });

          const changes: Partial<TriggerDraft> = {};
          if (input.name !== undefined) changes.name = input.name as string;
          if (input.description !== undefined) changes.description = input.description as string;
          const hasActionUpdate =
            input.prompt !== undefined ||
            input.skill_name !== undefined ||
            input.workspace_path !== undefined;

          if (hasActionUpdate) {
            // capability AND permissions are both carried over untouched. The
            // model may restate a trigger's prompt/skill/workspace; it may never
            // restate the authority that trigger runs under.
            changes.action = {
              prompt: (input.prompt as string) ?? existing.action.prompt,
              skillName: input.skill_name !== undefined ? input.skill_name as string : existing.action.skillName,
              workspacePath: input.workspace_path !== undefined ? input.workspace_path as string : existing.action.workspacePath,
              capability: existing.action.capability,
              permissions: existing.action.permissions,
            };
          }
          if (input.filter_type !== undefined || input.filter_keywords !== undefined || input.filter_pattern !== undefined || input.filter_field !== undefined) {
            changes.filter = {
              type: (input.filter_type as TriggerFilter['type']) ?? existing.filter.type,
              keywords: input.filter_keywords !== undefined ? input.filter_keywords as string[] : existing.filter.keywords,
              pattern: input.filter_pattern !== undefined ? input.filter_pattern as string : existing.filter.pattern,
              field: input.filter_field !== undefined ? input.filter_field as string : existing.filter.field,
            };
          }
          if (input.debounce_enabled !== undefined || input.debounce_seconds !== undefined) {
            changes.debounce = {
              enabled: (input.debounce_enabled as boolean) ?? existing.debounce.enabled,
              windowSeconds: (input.debounce_seconds as number) ?? existing.debounce.windowSeconds,
            };
          }

          if (input.workspace_path !== undefined) {
            const refusal = await port.prepareFolders({
              workspacePath: input.workspace_path as string,
              watchedPath: existing.source.type === 'file' ? existing.source.path : undefined,
            });
            if (refusal !== null) return refusal;
          }
          const outcome = await port.update(existing, changes);
          if ('refused' in outcome) return outcome.refused;
          return [
            format(t.triggerUpdated, { name: (input.name as string) || existing.name, id: triggerId }),
            t.triggerCapabilityUiNotice,
          ].join('\n');
        }

        case 'delete': {
          const triggerId = input.trigger_id as string | undefined;
          if (!triggerId) return t.errMissingTriggerId;

          const existing = triggers.find((trig) => trig.id === triggerId);
          if (!existing) return format(t.errTriggerNotFound, { id: triggerId });

          await port.remove(triggerId);
          return format(t.triggerDeleted, { name: existing.name, id: triggerId });
        }

        case 'pause': {
          const triggerId = input.trigger_id as string | undefined;
          if (!triggerId) return t.errMissingTriggerId;

          const existing = triggers.find((trig) => trig.id === triggerId);
          if (!existing) return format(t.errTriggerNotFound, { id: triggerId });
          if (existing.status === 'paused') return format(t.triggerAlreadyPaused, { name: existing.name });

          await port.setPaused(triggerId, true);
          return format(t.triggerPaused, { name: existing.name, id: triggerId });
        }

        case 'resume': {
          const triggerId = input.trigger_id as string | undefined;
          if (!triggerId) return t.errMissingTriggerId;

          const existing = triggers.find((trig) => trig.id === triggerId);
          if (!existing) return format(t.errTriggerNotFound, { id: triggerId });
          if (existing.status === 'active') return format(t.triggerAlreadyActive, { name: existing.name });

          await port.setPaused(triggerId, false);
          return format(t.triggerResumed, { name: existing.name, id: triggerId });
        }

        default:
          return format(t.errUnknownAction, { action });
      }
    },
    isConcurrencySafe: false,
  };
}
