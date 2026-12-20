import type { ToolDefinition, ToolExecutionContext } from '../../../types';
import { searchLimits } from '@abu/protocol/tool-limits';
import type { SearchOptions } from '../../search/providers';
import type { SearchOutcome } from '../../search/configured';
import { getTauriFetch } from '../../llm/tauriFetch';
import { getSettingsReader } from '../../agent/ports/settingsReader';
import { TOOL_NAMES } from '../toolNames';
import { getI18n, format } from '../../../i18n';

/**
 * Extract article content from raw HTML using Mozilla Readability.
 * Returns a clean Markdown representation of the main content.
 */
async function extractArticle(html: string, url: string): Promise<string | null> {
  try {
    const { Readability } = await import('@mozilla/readability');
    const { parseHTML } = await import('linkedom');
    const { document } = parseHTML(html);

    // Set base URL so Readability can resolve relative links
    try {
      const base = document.createElement('base');
      base.setAttribute('href', url);
      document.head.appendChild(base);
    } catch {
      // ignore if head not found
    }

    const article = new Readability(document).parse();
    if (!article || !article.content) return null;

    const parts: string[] = [];
    if (article.title) parts.push(`# ${article.title}`);
    if (article.byline) parts.push(`Author: ${article.byline}`);
    if (article.excerpt && article.excerpt !== article.title) {
      parts.push(`> ${article.excerpt}`);
    }
    parts.push('');
    parts.push(htmlToSimpleMarkdown(article.content));

    return parts.join('\n');
  } catch {
    return null;
  }
}

/** Lightweight HTML-to-Markdown conversion for article content. */
function htmlToSimpleMarkdown(html: string): string {
  return html
    // Block elements → newlines
    .replace(/<\/?(div|section|article|aside|main)[^>]*>/gi, '\n')
    // Headings
    .replace(/<h1[^>]*>(.*?)<\/h1>/gi, '\n# $1\n')
    .replace(/<h2[^>]*>(.*?)<\/h2>/gi, '\n## $1\n')
    .replace(/<h3[^>]*>(.*?)<\/h3>/gi, '\n### $1\n')
    .replace(/<h4[^>]*>(.*?)<\/h4>/gi, '\n#### $1\n')
    // Paragraphs
    .replace(/<p[^>]*>(.*?)<\/p>/gis, '\n$1\n')
    // Bold / italic
    .replace(/<(strong|b)[^>]*>(.*?)<\/\1>/gi, '**$2**')
    .replace(/<(em|i)[^>]*>(.*?)<\/\1>/gi, '*$2*')
    // Links
    .replace(/<a[^>]*href="([^"]*)"[^>]*>(.*?)<\/a>/gi, '[$2]($1)')
    // Images
    .replace(/<img[^>]*src="([^"]*)"[^>]*alt="([^"]*)"[^>]*\/?>/gi, '![$2]($1)')
    .replace(/<img[^>]*src="([^"]*)"[^>]*\/?>/gi, '![]($1)')
    // Lists
    .replace(/<li[^>]*>(.*?)<\/li>/gis, '- $1')
    .replace(/<\/?(ul|ol)[^>]*>/gi, '\n')
    // Code
    .replace(/<pre[^>]*><code[^>]*>(.*?)<\/code><\/pre>/gis, '\n```\n$1\n```\n')
    .replace(/<code[^>]*>(.*?)<\/code>/gi, '`$1`')
    // Blockquote
    .replace(/<blockquote[^>]*>(.*?)<\/blockquote>/gis, '\n> $1\n')
    // Horizontal rule
    .replace(/<hr[^>]*\/?>/gi, '\n---\n')
    // Line breaks
    .replace(/<br[^>]*\/?>/gi, '\n')
    // Strip remaining tags
    .replace(/<[^>]+>/g, '')
    // Decode common entities
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    // Clean up excessive newlines
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export const webSearchTool = createWebSearchTool(async (query, options) => {
  const { searchConfigured } = await import('../../search/configured');
  return searchConfigured(getSettingsReader().getSnapshot().auxiliaryServices.webSearch, query, options);
});

export const DEFAULT_SEARCH_MARKET = 'zh-CN';

export function createWebSearchTool(
  search: (query: string, options: SearchOptions, context?: ToolExecutionContext) => Promise<SearchOutcome>,
): ToolDefinition {
  return {
  name: TOOL_NAMES.WEB_SEARCH,
  description: 'Search the web for information. Returns search results with titles, URLs, and snippets. Use this when: (1) you encounter unfamiliar terms, proper nouns, or product names, (2) the user asks to research/investigate a topic, (3) you need current information. IMPORTANT: Keep proper nouns in original form (e.g. "OpenClaw" not "开放爪子"), prefer searching over guessing.',
  inputSchema: {
    type: 'object',
    properties: {
      query: { type: 'string', description: 'The search query' },
      count: { type: 'number', description: `Number of results to return (default ${searchLimits.defaultResults}, max ${searchLimits.maxResults})` },
      market: { type: 'string', description: 'Market/locale for results (default: zh-CN)' },
      freshness: { type: 'string', description: 'Freshness filter: Day, Week, Month (optional)' },
    },
    required: ['query'],
  },
  execute: async (input, context) => {
    const query = input.query as string;
    const count = Math.min(Math.max(1, Number(input.count) || searchLimits.defaultResults), searchLimits.maxResults);
    const market = (input.market as string) || DEFAULT_SEARCH_MARKET;
    const freshness = input.freshness as string | undefined;

    try {
      const tw = getI18n().toolResult.web;

      const response = await search(query, { count, market, freshness }, context);
      if ('missing' in response) return response.missing === 'key' ? tw.errNoApiKey : tw.errNoSearxngUrl;

      if (response.results.length === 0) {
        return format(tw.noResults, { query });
      }

      // Build output with hidden JSON marker for UI parsing + readable text for LLM
      const jsonMarker = `<!--SEARCH_JSON:${JSON.stringify(response.results)}-->`;

      const lines = response.results.map((r, i) => {
        const domain = r.source || '';
        return `${i + 1}. **${r.title}** — ${domain}\n   ${r.snippet}\n   🔗 ${r.url}`;
      });

      return `${jsonMarker}\n\n${format(tw.searchResults, { count: String(response.results.length), lines: lines.join('\n\n') })}`;
    } catch (err) {
      return format(getI18n().toolResult.web.searchError, { error: err instanceof Error ? err.message : String(err) });
    }
  },
  isConcurrencySafe: true,
  };
}

type HttpFetchResponse = Pick<Response, 'status' | 'statusText' | 'headers' | 'text'> & { truncated?: boolean };

/** Pretty-print JSON only up to this size. The cap protects memory; it does not cut the body. */
const JSON_PRETTY_PRINT_MAX_CHARS = 100_000;

/**
 * The result text of a response. On this computer the body is not cut here: the
 * result is bounded once, by `boundToolResult`, which saves the whole text to a
 * file. A host whose saved results the model cannot read passes `boundBody`,
 * which gets the body and its start in the result.
 */
export async function formatHttpFetchResponse(
  response: HttpFetchResponse, url: string, extract: string, context?: ToolExecutionContext,
  boundBody: (body: string, start: number) => string = body => body,
): Promise<string> {
  let page = await response.text();
  const contentType = response.headers.get('content-type') || '';
  if (extract === 'article' && contentType.includes('text/html')) {
    page = await extractArticle(page, url) ?? page;
  } else if (contentType.includes('application/json') && page.length <= JSON_PRETTY_PRINT_MAX_CHARS) {
    try { page = JSON.stringify(JSON.parse(page), null, 2); }
    catch { /* Keep the original body if the server sent malformed JSON. */ }
  }
  const status = `HTTP ${response.status} ${response.statusText}`;
  const heading = response.truncated
    ? `${status}\nThe remote server processed the request. The response body was truncated to 10 MiB.`
    : status;
  const start = heading.length + 2;
  const body = boundBody(page, start);
  context?.reportMetadata?.({ httpFetchOutcome: { status: response.status, statusText: response.statusText,
    body: [start, start + body.length], truncated: response.truncated === true || body !== page } });
  return `${heading}\n\n${body}`;
}

export const httpFetchTool: ToolDefinition = {
  name: TOOL_NAMES.HTTP_FETCH,
  description: 'Send an HTTP request to any URL. Supports GET/POST/PUT/DELETE/PATCH methods. More reliable and cross-platform than running curl via run_command. Returns the HTTP status code and response body. When reading web articles, use extract="article" to automatically extract the main content, significantly reducing noise and token consumption.',
  inputSchema: {
    type: 'object',
    properties: {
      url: { type: 'string', description: 'The URL to request' },
      method: { type: 'string', description: 'HTTP method: GET, POST, PUT, DELETE, PATCH (default: GET)' },
      headers: { type: 'object', description: 'Optional HTTP headers as key-value pairs' },
      body: { type: 'string', description: 'Optional request body (for POST/PUT/PATCH)' },
      extract: { type: 'string', enum: ['raw', 'article'], description: 'Response extraction mode. "article": extract main content as clean Markdown (recommended for web pages/articles). "raw": return raw response (for APIs, data, or when you need full page structure). Default: "article" for HTML responses.' },
    },
    required: ['url'],
  },
  execute: async (input, context) => {
    const url = input.url as string;
    const method = ((input.method as string) || 'GET').toUpperCase();
    const headers = (input.headers as Record<string, string>) || {};
    const body = input.body as string | undefined;
    const extract = (input.extract as string) || 'article';

    // ── Pre-flight guards ──────────────────────────────────────────
    // URL length cap (matches CC WebFetch). Blocks log-bomb + unreasonable inputs.
    if (url.length > 2000) {
      return `Error: URL too long (${url.length} chars, max 2000).`;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(url);
    } catch {
      return `Error: invalid URL: ${url}`;
    }

    // Reject embedded credentials — LLM should pass auth via headers, not URL.
    if (parsedUrl.username || parsedUrl.password) {
      return `Error: URLs with embedded credentials (user:pass@host) are not allowed. Use the headers argument to pass authentication.`;
    }

    // Hard-block cloud metadata endpoints — no legitimate desktop use case.
    // AWS/Azure: 169.254.169.254, GCP: metadata.google.internal, Alibaba: 100.100.100.200
    const CLOUD_METADATA_HOSTS = new Set([
      '169.254.169.254',
      'metadata.google.internal',
      '100.100.100.200',
    ]);
    if (CLOUD_METADATA_HOSTS.has(parsedUrl.hostname)) {
      return `Error: access to cloud metadata endpoint ${parsedUrl.hostname} is blocked.`;
    }

    const FETCH_TIMEOUT_MS = 60_000;
    const MAX_DOWNLOAD_BYTES = 10 * 1024 * 1024; // 10MB

    try {
      const fetchFn = await getTauriFetch();

      const options: RequestInit = {
        method,
        headers,
        signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
      };
      if (body && ['POST', 'PUT', 'PATCH'].includes(method)) {
        options.body = body;
      }

      const response = await fetchFn(url, options);

      // Pre-flight body size check via Content-Length. Servers that omit this
      // header are read whole; the general result bound spills a long one to a file.
      const contentLength = response.headers.get('content-length');
      if (contentLength) {
        const size = Number(contentLength);
        if (!isNaN(size) && size > MAX_DOWNLOAD_BYTES) {
          return `Error: response too large (${(size / 1024 / 1024).toFixed(1)}MB, max 10MB).`;
        }
      }

      return await formatHttpFetchResponse(response, url, extract, context);
    } catch (err) {
      return `Error making HTTP request: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
  // Although GET is normally read-only, this tool also accepts
  // POST/PUT/DELETE/PATCH. Keep the definition fail-closed as a whole so a
  // transport crash can never replay an HTTP mutation whose response was
  // lost after the remote server committed it.
  isConcurrencySafe: false,
};
