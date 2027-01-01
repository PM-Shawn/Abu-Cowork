import type { UpstreamErrorDetails } from '@/types';

/** What the model service answered, under the message whose run failed. */
export default function RunErrorDetails({ details }: { details: UpstreamErrorDetails }) {
  return (
    <>
      <div className="flex flex-wrap gap-x-3 gap-y-1 font-code text-caption text-label-secondary">
        <span>HTTP {details.status}</span>
        {details.error_type && (
          <span className="break-all">
            error_type: <span>{details.error_type}</span>
          </span>
        )}
        {details.traceId && (
          <span className="break-all">
            traceId: <span>{details.traceId}</span>
          </span>
        )}
      </div>
      {details.summary && (
        <p className="break-words text-ui-sm text-label-secondary">
          {details.summary}
        </p>
      )}
    </>
  );
}
