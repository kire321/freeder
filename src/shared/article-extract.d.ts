export function sanitizeArticleHTML(html: string, baseUrl: string, DOMParserImpl: any): { html: string; imageUrls: string[]; omitted: number };
export function extractArticleHTML(pageHtml: string, pageUrl: string, DOMParserImpl: any): { html: string; imageUrls: string[]; omitted: number };
export function collectImageUrlsFromHTML(html: string, baseUrl: string, DOMParserImpl: any): string[];
export function collectPrimaryFirstImageUrls(html: string, baseUrl: string, DOMParserImpl: any): string[];
export function parseSrcsetEntries(value: string): Array<{ url: string; descriptors: string }>;
