/** An unavailable or failed privileged runtime boundary terminates execution. */
export class RuntimeCapabilityFailure extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'RuntimeCapabilityFailure';
  }
}
