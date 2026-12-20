export const SECRET_KEYS = {
  provider: (id: string) => `provider:${id}`,
  auxWebSearch: 'aux:webSearch',
  auxImageGen: 'aux:imageGen',
  imageGenBackend: (id: string) => `imagegen:${id}`,
  accountCredentials: 'account:credentials:v1',
} as const;
