/**
 * JSON-RPC error codes. The first five are JSON-RPC 2.0's own; the rest sit in the range
 * JSON-RPC leaves to the server (-32000 to -32099).
 */
export const RpcErrorCode = {
  parseError: -32700,
  invalidRequest: -32600,
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  /** A request other than `session.hello` arrived before the handshake. */
  helloRequired: -32001,
  /** `events.subscribe` asked for events older than the 7 days the server keeps; re-read the lists. */
  eventsExpired: -32002,
  /**
   * A `clientRequestId` was reused with different content, or the server is busy with what the
   * request acts on (it is still starting, the conversation's cloud run is stopping, a task is
   * changing a folder, no computer has synced the run settings) and takes the same request later.
   */
  requestConflict: -32003,
  notFound: -32004,
  /** An approval, answer or outcome choice arrived after another device already settled it. */
  alreadyHandled: -32005,
  diskFull: -32006,
  /** A file was sent to a name a folder holds in the cloud folder. */
  nameTakenByFolder: -32007,
  /** A file was sent into a folder whose name a file holds in the cloud folder (`a.txt/b.txt`). */
  nameTakenByFile: -32008,
  /** The server has no model to run a task with; choose one on a paired computer first. */
  noModelConfigured: -32009,
  /** The conversation's file changes of a move did not finish; the server finishes them when it starts again. */
  fileChangesUnfinished: -32010,
  /** A step of the conversation has an outcome no one has confirmed yet, so it does not move. */
  outcomeUnknown: -32011,
  focusChanged: -32012,
  inputFailed: -32013,
  /** A request its computer took back (`tasks.abandonCreate`, `inputs.revoke`): it has no effect any more. */
  createAbandoned: -32014,
  /** The server is backing up, restoring, updating or stopping: send the request again once it is back. */
  maintenance: -32015,
  /** Some computers treat the two spellings as the same name. */
  nameTakenBySpelling: -32016,
  /** The server could not obtain an HTTPS certificate for Webhook callbacks. */
  certificateFailed: -32017,
  /** The request names other server data than the receiver holds (a backup was restored since). Nothing was carried out. */
  dataEpochChanged: -32018,
  /** The computer has as many unfinished uploads as it may keep: finish or release one, then send the request again. */
  tooManyUploads: -32019,
  /** The upload a task was to work in is no longer here: upload the folder again, then send the request again. */
  uploadGone: -32020,
  /** The files of a message are no longer here: upload them again, then send the request again. */
  attachmentsGone: -32021,
  /** The conversation is being stopped, moved or written; send the request again shortly. */
  conversationBusy: -32022,
  /** The server no longer keeps the snapshot of `conversations.snapshot`: read it from the start. */
  snapshotExpired: -32023,
  /** Another device, or another request of this one, brought the message. */
  notYours: -32024,
} as const;
export type RpcErrorCode = typeof RpcErrorCode[keyof typeof RpcErrorCode];

export class ProtocolError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ProtocolError';
  }
}
