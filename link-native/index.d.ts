export class LinkEndpoint {
  private constructor()
  static bind(opts: {
    secretKey: Uint8Array
    relayUrls: string[]
    alpns: string[]
    bindPort?: number
    disableRelay?: boolean
  }): Promise<LinkEndpoint>
  readonly endpointId: string
  connect(endpointId: string, alpn: string, opts?: { directAddrs?: string[]; relayUrl?: string }): Promise<LinkConnection>
  accept(): Promise<LinkConnection>
  close(): Promise<void>
}

export class LinkConnection {
  private constructor()
  readonly remoteEndpointId: string
  readonly alpn: string
  openBi(): Promise<LinkStream>
  acceptBi(): Promise<LinkStream>
  close(code: number, reason: string): void
  /** Resolves when the connection ends: the peer's code and reason if the peer closed it, else null. */
  closed(): Promise<{ code: number; reason: string } | null>
}

export class LinkStream {
  private constructor()
  write(chunk: Uint8Array): Promise<void>
  finish(): Promise<void>
  read(max: number): Promise<Uint8Array | null>
}

export class Spake2State {
  private constructor()
  private readonly opaque: never
}
export function generateSecretKey(): Uint8Array
/** Who is connected to a Unix domain socket: SO_PEERCRED on Linux, getpeereid on macOS. Throws on Windows. */
export function peerCredentials(fd: number): { uid: number; gid: number; groups: number[] }
export function spake2Start(side: 'A' | 'B', password: Uint8Array, idA: Uint8Array, idB: Uint8Array): {
  state: Spake2State
  message: Uint8Array
}
/** Compare the peer's 32-byte confirmation with expectedPeerConfirmation using crypto.timingSafeEqual before registration. */
export function spake2Finish(state: Spake2State, peerMessage: Uint8Array): {
  sealKey: Uint8Array
  confirmation: Uint8Array
  expectedPeerConfirmation: Uint8Array
}
export function sealPairMessage(sealKey: Uint8Array, direction: 'toServer' | 'toClient', plaintext: Uint8Array): {
  nonce: Uint8Array
  ciphertext: Uint8Array
}
export function openPairMessage(sealKey: Uint8Array, direction: 'toServer' | 'toClient', nonce: Uint8Array, ciphertext: Uint8Array): Uint8Array
