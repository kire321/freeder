// Hand-maintained type surface for controller.js (thai-rpg lesson: tsc fails
// with TS2305 on any export missing here, even when the runtime ESM import works).
export const ARTICLES_PER_FEED: number;
export const FULL_CONTENT_PER_FEED: number;
export const MAX_IMAGES_PER_ARTICLE: number;
export const STALE_MS: number;
export const AUTOSYNC_MS: number;
export const READ_ARTICLE_TTL_MS: number;
export const DOWNLOAD_TTL_MS: number;
export const DOWNLOAD_STATES: string[];

export function isHttpFailureMessage(message: any): boolean;
export function normalizeLoadedState(feeds: any[], articles: any[]): { feeds: any[]; articles: any[] };
// Transient feed-inline content stash (see controller.js): lets an explicit
// download of a full-text-feed article succeed from the feed copy without a
// page fetch, while 'none' articles never persist full content.
export function rememberFeedInlineContent(id: string, html: string): void;
export function peekFeedInlineContent(id: string): string | undefined;
export function consumeFeedInlineContent(id: string): void;
export function clearFeedInlineContent(): void;

export function makeInitialState(): any;
export function parseOPML(xmlText: string, DOMParserImpl: any): Array<{ title: string; xmlUrl: string; htmlUrl: string }>;
export function buildOPML(feeds: any[]): string;
export function parseFeed(xmlText: string, feedUrl: string, DOMParserImpl: any): { title: string; htmlUrl: string; items: any[] };
export function getProps(state: any, env: any): any;
export const Handlers: Record<string, (state: any, env: any, ...args: any[]) => any> & {
  needsAutoSync(state: any, env: any): boolean;
};
export function sanitizeArticleHTML(html: string, baseUrl: string, DOMParserImpl: any): { html: string; imageUrls: string[]; omitted: number };
export function extractArticleHTML(pageHtml: string, pageUrl: string, DOMParserImpl: any): { html: string; imageUrls: string[]; omitted: number };
