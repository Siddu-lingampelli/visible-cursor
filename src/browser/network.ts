import type { CdpClient } from '../cdp/client.js';
import type { NetworkRouteRule } from '../types.js';

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '.*')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '.');
  return new RegExp(escaped, 'i');
}

/**
 * Manages CDP `Fetch` request interception/mocking and `Network.setBlockedURLs`
 * across active Chrome page sessions.
 */
export class NetworkInterceptor {
  private rules: NetworkRouteRule[] = [];
  private blockedPatterns: string[] = [];
  private enabledSessions = new Set<string>();
  private nextRuleId = 1;

  getRules(): NetworkRouteRule[] {
    return [...this.rules];
  }

  getBlockedPatterns(): string[] {
    return [...this.blockedPatterns];
  }

  async attachSession(cdp: CdpClient, sessionId: string): Promise<void> {
    if (this.blockedPatterns.length > 0) {
      await cdp
        .send('Network.setBlockedURLs', { urls: this.blockedPatterns }, sessionId)
        .catch(() => {});
    }
    if (this.rules.length > 0 && !this.enabledSessions.has(sessionId)) {
      await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sessionId);
      this.enabledSessions.add(sessionId);
    }
  }

  async addRoute(
    cdp: CdpClient,
    sessionIds: string[],
    ruleInput: Omit<NetworkRouteRule, 'id'>
  ): Promise<NetworkRouteRule> {
    const rule: NetworkRouteRule = {
      id: `route-${this.nextRuleId++}`,
      ...ruleInput,
    };
    this.rules.push(rule);

    for (const sid of sessionIds) {
      if (!this.enabledSessions.has(sid)) {
        await cdp.send('Fetch.enable', { patterns: [{ urlPattern: '*' }] }, sid);
        this.enabledSessions.add(sid);
      }
    }
    return rule;
  }

  async removeRoute(
    cdp: CdpClient,
    sessionIds: string[],
    urlPatternOrId?: string
  ): Promise<{ removed: number; remaining: number }> {
    const before = this.rules.length;
    if (!urlPatternOrId) {
      this.rules = [];
    } else {
      this.rules = this.rules.filter(
        (r) => r.id !== urlPatternOrId && r.urlPattern !== urlPatternOrId
      );
    }

    if (this.rules.length === 0) {
      for (const sid of sessionIds) {
        if (this.enabledSessions.has(sid)) {
          await cdp.send('Fetch.disable', {}, sid).catch(() => {});
          this.enabledSessions.delete(sid);
        }
      }
    }

    return { removed: before - this.rules.length, remaining: this.rules.length };
  }

  async setBlockedUrls(cdp: CdpClient, sessionIds: string[], patterns: string[]): Promise<string[]> {
    this.blockedPatterns = [...patterns];
    for (const sid of sessionIds) {
      await cdp.send('Network.setBlockedURLs', { urls: this.blockedPatterns }, sid);
    }
    return this.getBlockedPatterns();
  }

  async handleRequestPaused(
    cdp: CdpClient,
    sessionId: string,
    params: { requestId?: string; request?: { url?: string } }
  ): Promise<void> {
    const requestId = params.requestId;
    const url = params.request?.url ?? '';
    if (!requestId) return;

    const matched = this.rules.find((r) => {
      if (r.urlPattern === '*') return true;
      return wildcardToRegex(r.urlPattern).test(url) || url.includes(r.urlPattern);
    });

    if (!matched) {
      await cdp.send('Fetch.continueRequest', { requestId }, sessionId).catch(() => {});
      return;
    }

    if (matched.abort) {
      await cdp
        .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }, sessionId)
        .catch(() => {});
      return;
    }

    const headerMap: Record<string, string> = {
      'Content-Type': matched.contentType ?? 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      ...(matched.headers ?? {}),
    };
    const responseHeaders = Object.entries(headerMap).map(([name, value]) => ({ name, value }));
    const bodyBase64 = Buffer.from(matched.body ?? '', 'utf8').toString('base64');

    await cdp
      .send(
        'Fetch.fulfillRequest',
        {
          requestId,
          responseCode: matched.status ?? 200,
          responseHeaders,
          body: bodyBase64,
        },
        sessionId
      )
      .catch(() => {});
  }
}

/** Fetches the cached response body for a captured requestId via `Network.getResponseBody`. */
export async function fetchNetworkResponseBody(
  cdp: CdpClient,
  sessionId: string,
  requestId: string
): Promise<{ body: string; base64Encoded: boolean }> {
  const res = await cdp.send<{ body?: string; base64Encoded?: boolean }>(
    'Network.getResponseBody',
    { requestId },
    sessionId
  );
  return {
    body: res.body ?? '',
    base64Encoded: Boolean(res.base64Encoded),
  };
}
