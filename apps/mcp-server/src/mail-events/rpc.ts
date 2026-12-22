// Puts MCP Events on an McpServer: the `events` capability in the initialize
// result and the three events/* methods, on the same authenticated endpoint
// as the tools.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { ServerCapabilities } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { McpAuthContext } from '../auth.js';
import type { EventSubscriptionService } from './subscriptions.js';

/**
 * The SDK's capability type predates MCP Events, but its server sends the
 * registered capabilities verbatim in the initialize result, so the extra
 * member reaches the wire. The intersection keeps the value a valid
 * ServerCapabilities for the compiler.
 */
type ServerCapabilitiesWithEvents = ServerCapabilities & { events: Record<string, never> };

// Params are validated by the service, which answers -32602 with a readable
// message; a strict schema here would surface as an opaque internal error.
const requestSchema = <Method extends string>(method: Method) =>
  z.object({ method: z.literal(method), params: z.unknown().optional() });

/** Registers the events/* methods; call before the server connects. */
export function registerMailEvents(
  server: McpServer,
  service: EventSubscriptionService,
  auth: McpAuthContext,
): void {
  // Advertised to OAuth clients only: a client id and secret cannot subscribe,
  // and the methods tell such a client so.
  if (auth.method === 'bearer') {
    const capabilities: ServerCapabilitiesWithEvents = { events: {} };
    server.server.registerCapabilities(capabilities);
  }
  server.server.setRequestHandler(requestSchema('events/list'), (request) =>
    service.list(auth, request.params),
  );
  server.server.setRequestHandler(requestSchema('events/subscribe'), (request) =>
    service.subscribe(auth, request.params),
  );
  server.server.setRequestHandler(requestSchema('events/unsubscribe'), (request) =>
    service.unsubscribe(auth, request.params),
  );
}
