import { useMemo, type ComponentProps, type ReactNode } from 'react';
import { Popover } from '@/components/ds/popover';
import { Pressable } from '@/components/ds/pressable';
import { Spinner } from '@/components/ds/spinner';
import { Tooltip } from '@/components/ds/tooltip';
import { useI18n, format } from '@/i18n';
import { useCloudConversationId } from '@/hooks/useConversationMove';
import { useChatStore } from '@/stores/chatStore';
import { useCloudTaskStore } from '@/stores/cloudTaskStore';
import { useSettingsStore } from '@/stores/settingsStore';
import { useConversationModel } from '@/hooks/useConversationModel';
import { calculateWarningLevel, getDisplayPercent } from '@/core/context/autoCompact';
import { isCompactBoundary } from '@/core/context/compactBoundary';
import { estimateMessageTokens } from '@/core/context/tokenEstimator';
import {
  BUCKET_KEYS,
  distributeWithConservation,
  type UsageBreakdownBuckets,
} from '@/core/context/usageBreakdown';
import { resolveContextWindow } from '@/core/llm/contextWindow';
import { localServerKind } from '@/core/llm/localProvider';
import { resolveModelDeclared } from '@/core/llm/resolveModelDeclared';
import { useDiscoveredCapsStore } from '@/stores/discoveredCapabilitiesStore';
import { cn } from '@/lib/utils';

const RING_SIZE = 22;
const RING_RADIUS = 8;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;
const VIEWBOX = '0 0 22 22';
const CENTER = 11;

type BreakdownKey = (typeof BUCKET_KEYS)[number];

// Categories, not states: neutral greys of different depth. Every row names its category.
const BREAKDOWN_COLORS: Record<BreakdownKey, string> = {
  systemPrompt: 'bg-label',
  tools: 'bg-label-secondary',
  mcp: 'bg-label-placeholder',
  skills: 'bg-control-border',
  conversation: 'bg-label-tertiary',
};

// Fallback overhead for the only case with no published usage at all: a
// conversation reopened from history that hasn't run a turn since app start.
// Picked to underestimate rather than overestimate — better to slightly
// understate the water level than to scare the user with a false positive.
const FALLBACK_OVERHEAD_TOKENS = 5000;

function formatK(n: number): string {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

// High usage is a warning state; the number next to it in the hover text is its words.
function levelColorClass(level: 0 | 1 | 2 | 3): string {
  switch (level) {
    case 0: return 'text-label-secondary';
    case 1: return 'text-warning';
    case 2: return 'text-warning';
    case 3: return 'text-danger';
  }
}

// The Popover hands its props (open state, click, ref) to this component; spreading them
// onto the Pressable lets the Tooltip wrap it.
function RingTrigger({ tooltip, className, ...props }: ComponentProps<'button'> & { tooltip: ReactNode }) {
  return (
    <Tooltip content={tooltip}>
      <Pressable
        className={cn('inline-flex select-none items-center justify-center rounded-full', className)}
        style={{ width: RING_SIZE, height: RING_SIZE }}
        {...props}
      />
    </Tooltip>
  );
}

function isValidBreakdown(
  breakdown: (UsageBreakdownBuckets & { version: number }) | undefined,
  tokensUsed: number,
  tokensMax: number,
): breakdown is UsageBreakdownBuckets & { version: 1 } {
  if (
    breakdown?.version !== 1
    || !Number.isSafeInteger(tokensUsed)
    || tokensUsed < 0
    || !Number.isSafeInteger(tokensMax)
    || tokensMax <= 0
  ) {
    return false;
  }

  let bucketTotal = 0;
  for (const key of BUCKET_KEYS) {
    const value = breakdown[key];
    if (!Number.isSafeInteger(value) || value < 0) return false;
    bucketTotal += value;
    if (!Number.isSafeInteger(bucketTotal)) return false;
  }
  return bucketTotal === tokensUsed;
}

export default function ContextIndicator({ conversationId }: { conversationId: string }) {
  const { t } = useI18n();
  // A conversation in the cloud runs on the server, which tells what its requests take.
  const cloudId = useCloudConversationId(conversationId);
  const cloudUsage = useCloudTaskStore((s) => (cloudId ? s.contextUsage[cloudId] : undefined));
  const localUsage = useChatStore((s) => s.conversations[conversationId]?.contextUsage);
  const publishedUsage = cloudUsage ?? localUsage;
  const messages = useChatStore((s) => s.conversations[conversationId]?.messages);
  const compactingInCloud = useCloudTaskStore((s) => Boolean(cloudId && s.conversations[cloudId]?.compaction?.state === 'running'));
  const compressingHere = useChatStore((s) => s.conversations[conversationId]?.isCompressing ?? false);
  const isCompressing = compressingHere || compactingInCloud;
  const userContextWindow = useSettingsStore((s) => s.contextWindowSize);
  const model = useConversationModel(conversationId);
  const providers = useSettingsStore((s) => s.providers);
  const activeModelId = model.modelId;
  const provider = providers.find((p) => p.id === model.providerId);
  const discoveredWindow = useDiscoveredCapsStore((s) => (provider ? s.get(provider.id, activeModelId)?.contextWindow : undefined));
  const discoveredProbe = useDiscoveredCapsStore((s) => (provider ? s.get(provider.id, activeModelId)?.contextWindowProbe : undefined));

  // agentLoop's published snapshot is the truth: the size of what was sent (after
  // compaction and the budget gate), the provider's own count once the request
  // returned usage. On top of it we estimate ONLY the messages appended since the
  // publish anchor — the assistant reply currently streaming — which keeps the
  // ring live without re-counting, and thereby un-compacting, the history.
  //
  // A conversation reopened after restart has no published snapshot: the ring
  // starts from the prompt size the provider reported for the newest answer that
  // recorded one, plus an estimate of what came after it. Only a conversation
  // with no such answer is estimated from its raw history.
  const usage = useMemo(() => {
    if (publishedUsage) {
      // Validate the persisted/imported snapshot before any arithmetic. JSON can
      // turn invalid numeric values into `null`, and JavaScript would otherwise
      // coerce `null + tailTokens` to a plausible zero; a positive tail could
      // similarly hide a negative published value.
      const publishedBreakdown = isValidBreakdown(
        publishedUsage.breakdown,
        publishedUsage.tokensUsed,
        publishedUsage.tokensMax,
      ) ? publishedUsage.breakdown : undefined;
      const anchor = publishedUsage.messageCountAtPublish;
      // `messages.length < anchor` means history shrank under us (revert / delete).
      // Add nothing rather than guess; the next turn republishes an exact anchor.
      const tail = typeof anchor === 'number' && messages && messages.length > anchor
        ? messages.slice(anchor).filter((message) => !isCompactBoundary(message))
        : [];
      const tailTokens = tail.length > 0 ? estimateMessageTokens(tail) : 0;
      const tokensUsed = publishedUsage.tokensUsed + tailTokens;
      const tokensMax = publishedUsage.tokensMax;
      const breakdown = publishedBreakdown
        ? {
            ...publishedBreakdown,
            conversation: publishedBreakdown.conversation + tailTokens,
          }
        : undefined;
      return {
        percent: getDisplayPercent(tokensUsed, tokensMax),
        tokensUsed,
        tokensMax,
        breakdown,
      };
    }
    if (!messages || messages.length === 0) return undefined;
    // Resolve the denominator locally so the indicator never overstates capacity
    // (e.g. a 200k user setting on a 128k mimo model).
    let lastMeasured = messages.length - 1;
    while (lastMeasured >= 0 && messages[lastMeasured].usage?.promptTokens === undefined) lastMeasured -= 1;
    const tokensUsed = lastMeasured >= 0
      ? messages[lastMeasured].usage!.promptTokens! + estimateMessageTokens(
          messages.slice(lastMeasured).filter((message) => !isCompactBoundary(message)),
        )
      : FALLBACK_OVERHEAD_TOKENS + estimateMessageTokens(messages);
    const tokensMax = resolveContextWindow({
      modelId: activeModelId,
      userSetting: resolveModelDeclared(provider, activeModelId)?.maxInputTokens,
      probed: provider?.models.find((model) => model.id === activeModelId)?.contextWindow,
      discovered: discoveredWindow,
      discoveredProbe,
      isLocal: localServerKind(provider) !== null,
      ceiling: userContextWindow,
    }).size;
    return { percent: getDisplayPercent(tokensUsed, tokensMax), tokensUsed, tokensMax };
  }, [messages, publishedUsage, userContextWindow, activeModelId, provider, discoveredWindow, discoveredProbe]);

  const level: 0 | 1 | 2 | 3 = usage
    ? calculateWarningLevel(usage.tokensUsed, usage.tokensMax)
    : 0;

  // `usage.percent` is already clamped to 0–100 by getDisplayPercent.
  const dashOffset = usage
    ? RING_CIRCUMFERENCE * (1 - usage.percent / 100)
    : RING_CIRCUMFERENCE;

  const tooltipText = isCompressing
    ? t.chat.contextTooltipCompressing
    : usage
      ? format(t.chat.contextTooltipUsage, {
          percent: String(usage.percent),
          used: formatK(usage.tokensUsed),
          max: formatK(usage.tokensMax),
        })
      : t.chat.contextTooltipIdle;

  const usageSummaryText = usage
    ? format(t.chat.contextTooltipUsage, {
        percent: String(usage.percent),
        used: formatK(usage.tokensUsed),
        max: formatK(usage.tokensMax),
      })
    : t.chat.contextTooltipIdle;

  const breakdown = usage && isValidBreakdown(
    usage.breakdown,
    usage.tokensUsed,
    usage.tokensMax,
  ) ? usage.breakdown : undefined;
  const breakdownPercents = breakdown && usage
    ? distributeWithConservation(breakdown, usage.percent)
    : undefined;
  const breakdownRows = breakdown && breakdownPercents
    ? BUCKET_KEYS.map((key) => ({
        key,
        tokens: breakdown[key],
        percent: breakdownPercents[key],
        label: t.chat.contextBreakdown[key],
      }))
    : [];
  const freePercent = usage ? Math.max(0, 100 - usage.percent) : 100;
  const freeTokens = usage ? Math.max(0, usage.tokensMax - usage.tokensUsed) : 0;

  const indicatorGraphic = isCompressing ? (
    <Spinner size="sm" labelHidden label={tooltipText} />
  ) : (
    <svg width={RING_SIZE} height={RING_SIZE} viewBox={VIEWBOX}>
      <circle
        cx={CENTER} cy={CENTER} r={RING_RADIUS}
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        className="text-separator"
      />
      {usage && (
        <circle
          cx={CENTER} cy={CENTER} r={RING_RADIUS}
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={RING_CIRCUMFERENCE}
          strokeDashoffset={dashOffset}
          transform={`rotate(-90 ${CENTER} ${CENTER})`}
          className={cn('transition-[stroke-dashoffset,color] duration-slow', levelColorClass(level))}
        />
      )}
    </svg>
  );

  const tooltipContent = (
    <span className="flex flex-col items-start">
      {!isCompressing && (
        <span className="text-caption text-label-secondary">{t.chat.contextTooltipSubtitle}</span>
      )}
      <span>{tooltipText}</span>
    </span>
  );

  if (!breakdown || !breakdownPercents || !usage) {
    return (
      <Tooltip content={tooltipContent}>
        <span
          aria-label={tooltipText}
          data-testid="context-indicator"
          className="inline-flex select-none items-center justify-center"
          style={{ width: RING_SIZE, height: RING_SIZE }}
        >
          {indicatorGraphic}
        </span>
      </Tooltip>
    );
  }

  return (
    <Popover
      side="top"
      align="end"
      trigger={(
        <RingTrigger tooltip={tooltipContent} aria-label={tooltipText} data-testid="context-indicator">
          {indicatorGraphic}
        </RingTrigger>
      )}
    >
      <div
        role="group"
        aria-label={t.chat.contextBreakdown.title}
        data-testid="context-breakdown-popover"
        data-tokens-used={usage.tokensUsed}
        className="space-y-3"
      >
        <div className="space-y-1">
          <h3 className="text-ui font-medium text-label">
            {t.chat.contextBreakdown.title}
          </h3>
          <p
            className="text-caption text-label-tertiary"
            data-testid="context-breakdown-header"
          >
            {usageSummaryText}
          </p>
        </div>

        <div
          role="img"
          aria-label={`${t.chat.contextBreakdown.free}: ${formatK(freeTokens)} · ${freePercent}%`}
          className="flex h-2 w-full overflow-hidden rounded-full bg-fill"
          data-testid="context-breakdown-bar"
        >
          {breakdownRows.map((row) => (
            <span
              key={row.key}
              aria-hidden="true"
              className={cn('h-full shrink-0', BREAKDOWN_COLORS[row.key])}
              style={{ width: `${row.percent}%` }}
            />
          ))}
        </div>

        <ul className="space-y-2">
          {breakdownRows.map((row) => (
            <li
              key={row.key}
              className="flex items-center justify-between gap-4 text-ui-sm"
              data-testid={`context-breakdown-row-${row.key}`}
              data-tokens={row.tokens}
            >
              <span className="flex min-w-0 items-center gap-2 text-label-secondary">
                <span
                  aria-hidden="true"
                  className={cn('size-2 shrink-0 rounded-full', BREAKDOWN_COLORS[row.key])}
                />
                <span className="truncate">{row.label}</span>
              </span>
              <span className="flex shrink-0 items-center gap-2 text-caption text-label-tertiary">
                <span data-testid={`context-breakdown-tokens-${row.key}`}>
                  {formatK(row.tokens)}
                </span>
                <span aria-hidden="true">·</span>
                <span data-testid={`context-breakdown-percent-${row.key}`}>
                  {row.percent}%
                </span>
              </span>
            </li>
          ))}
        </ul>
      </div>
    </Popover>
  );
}
