import { McpServer, createMcpHandler, requireScopes } from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { z } from 'zod';
import { ShareServiceError } from './share-service.js';

// Mount createMcpMiddleware({ shareService }) at /mcp behind OAuth bearer
// middleware (for example requireBearerAuth from @modelcontextprotocol/express).
// requireBearerAuth verifies the Authorization header and attaches the
// verified AuthInfo to req.auth; the Node adapter forwards req.auth to the MCP
// handler as authInfo, which createMcpHandler passes to the per-request server
// factory and scope challenges. Mount /mcp before any global express.json()
// middleware, as app.js does: req.body is then absent and the Node adapter
// consumes the raw request stream itself (including its size limit and
// malformed/oversized body handling). Raw MCP request bodies are bounded to
// MCP_MAX_REQUEST_BODY_BYTES (128 KiB), well above tool payloads. If a caller
// has already parsed the body, the wrapper still passes req.body through, so
// parsed-body mode remains supported.
//
// Example:
//   const shareService = createShareService({ store, telemetry, viewers, sharingOrigin });
//   const mcp = createMcpMiddleware({ shareService, onError: error => logger.error('MCP error', errorDetails(error)) });
//   app.all('/mcp', requireBearerAuth({ verifier, expectedResource: new URL(`${config.publicOrigin}/mcp`), resourceMetadataUrl }), mcp);
//   app.use(express.json());
//   // On shutdown: await mcp.close();

export const MCP_SCOPES = Object.freeze({
  vehiclesRead: 'vehicles:read',
  sharesRead: 'shares:read',
  sharesCreate: 'shares:create'
});

// Upper bound on raw HTTP MCP request bodies (adapter and handler). Tool
// payloads are tiny; the SDK default is 4 MiB.
export const MCP_MAX_REQUEST_BODY_BYTES = 128 * 1024;

const SERVER_VERSION = '1.0.0';
const DEFAULT_DURATION_MINUTES = 240;
const MAX_DURATION_MINUTES = 7 * 24 * 60;

const vehicleSchema = z.object({
  id: z.string(),
  name: z.string()
});

const listVehiclesOutputSchema = z.object({
  vehicles: z.array(vehicleSchema)
});

const identifyVehicleInputSchema = z.object({
  latitude: z.number().min(-90, 'Latitude must be between -90 and 90.').max(90, 'Latitude must be between -90 and 90.')
    .describe('Current latitude of the user in decimal degrees (-90 to 90).'),
  longitude: z.number().min(-180, 'Longitude must be between -180 and 180.').max(180, 'Longitude must be between -180 and 180.')
    .describe('Current longitude of the user in decimal degrees (-180 to 180).'),
  destinationLatitude: z.number().min(-90, 'Destination latitude must be between -90 and 90.').max(90, 'Destination latitude must be between -90 and 90.').optional()
    .describe('Optional destination latitude in decimal degrees (-90 to 90). Requires destinationLongitude.'),
  destinationLongitude: z.number().min(-180, 'Destination longitude must be between -180 and 180.').max(180, 'Destination longitude must be between -180 and 180.').optional()
    .describe('Optional destination longitude in decimal degrees (-180 to 180). Requires destinationLatitude.')
}).refine(
  input => (input.destinationLatitude === undefined) === (input.destinationLongitude === undefined),
  { message: 'Provide both destinationLatitude and destinationLongitude, or neither.', path: ['destinationLatitude'] }
);

const identifyVehicleOutputSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('matched'),
    vehicle: vehicleSchema
  }),
  z.object({
    status: z.literal('ambiguous'),
    candidates: z.array(vehicleSchema)
  }),
  z.object({
    status: z.literal('no_match'),
    candidates: z.array(vehicleSchema)
  })
]);

const createShareInputSchema = z.object({
  carId: z.string().describe('Vehicle ID returned by list_vehicles or identify_vehicle.'),
  label: z.string().max(100, 'Link names must be 100 characters or fewer.').optional()
    .describe('Optional link name, up to 100 characters. A numbered name is generated when omitted.'),
  durationMinutes: z.number().int().min(1, 'Enter a duration of at least 1 minute.')
    .max(MAX_DURATION_MINUTES, 'Expiration must be within 7 days from now.')
    .default(DEFAULT_DURATION_MINUTES)
    .describe('Optional lifetime in whole minutes from 1 to 10080. When Grok is running in a user\'s Tesla and no expiry is requested, set this to the vehicle\'s current remaining minutes to arrival from the local vehicle tools, rounded up, plus 30 minutes. Omit it for the 4-hour default.')
});

const createShareOutputSchema = z.object({
  id: z.string(),
  url: z.string(),
  label: z.string(),
  vehicle: vehicleSchema,
  createdAt: z.number().describe('Creation time in epoch milliseconds.'),
  expiresAt: z.number().describe('Expiration time in epoch milliseconds.')
});

const listSharesInputSchema = z.object({
  includeExpired: z.boolean().default(false)
    .describe('Include links that expired within the last 24 hours (older expired links are pruned).')
});

const shareSummarySchema = z.object({
  id: z.string(),
  label: z.string(),
  carId: z.string(),
  vehicleName: z.string(),
  url: z.string().optional().describe('Only present for active links whose token is recoverable.'),
  createdAt: z.number().describe('Creation time in epoch milliseconds.'),
  expiresAt: z.number().describe('Expiration time in epoch milliseconds.'),
  status: z.enum(['active', 'expired']),
  activeViewerCount: z.number().int().nonnegative()
    .describe('Number of currently connected active viewer tabs (live streams), not unique or historical viewers.')
});

const listSharesOutputSchema = z.object({
  shares: z.array(shareSummarySchema)
});

function toolError(message) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

// Untrusted vehicle names, IDs, and labels are embedded in human-readable tool
// text as JSON-quoted strings so newlines, control characters, and markup
// cannot forge extra rows or inject into an LLM/display channel. Structured
// content still carries the original values.
function quoteText(value) {
  return JSON.stringify(String(value)).replace(/[<>&\u2028\u2029]/g, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function runTool(reportError, authInfo, scope, callback) {
  if (!authInfo) return toolError('Authentication is required.');
  if (!Array.isArray(authInfo.scopes) || !authInfo.scopes.includes(scope)) {
    return toolError(`This tool requires the ${scope} scope.`);
  }
  try {
    return callback();
  } catch (error) {
    if (error instanceof ShareServiceError) return toolError(error.message);
    reportError(error);
    return toolError('Unable to complete the request.');
  }
}

function buildServer(ctx, shareService, reportError) {
  const authInfo = ctx.authInfo;
  const server = new McpServer(
    { name: 'TeslaETA', version: SERVER_VERSION },
    { instructions: 'Manage TeslaETA vehicle sharing links. Links provide read-only trip information such as destination, location, and estimated time to arrival; they cannot control or modify the vehicle. Whenever a request needs a vehicle and none is named, use identify_vehicle first. If Grok is running in the user\'s Tesla, assume the matched vehicle is the car being discussed unless the user specifies another. If Grok is running in the user\'s Tesla, avoid reading sharing URLs aloud unless the user specifically asks; they are long and random. If identification is ambiguous, retry with fresh location coordinates when available; if it is still ambiguous or returns no match, ask the user to choose from the returned candidates.' }
  );

  server.registerTool('list_vehicles', {
    title: 'List vehicles',
    description: 'List all vehicles available for sharing links. Returns only vehicle IDs and display names, never VINs or location. Use this when the user asks which vehicles are available or needs to choose a vehicle by name. Requires the vehicles:read scope.',
    inputSchema: z.object({}),
    outputSchema: listVehiclesOutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    scopeChallenge: requireScopes(MCP_SCOPES.vehiclesRead)
  }, () => runTool(reportError, authInfo, MCP_SCOPES.vehiclesRead, () => {
    const vehicles = shareService.listVehicles();
    return {
      content: [{ type: 'text', text: vehicles.length ? vehicles.map(vehicle => `${quoteText(vehicle.name)} (${quoteText(vehicle.id)})`).join('\n') : 'No vehicles are configured.' }],
      structuredContent: { vehicles }
    };
  }));

  server.registerTool('create_share', {
    title: 'Create sharing link',
    description: 'Create a read-only vehicle sharing link that shows trip information such as the vehicle\'s destination, location, and estimated time to arrival until the link expires. The link cannot control or modify the vehicle. When a request needs a vehicle and none is named, use identify_vehicle first and use the matched vehicle ID; ask the user if identification is ambiguous or returns no match. If Grok is running in a user\'s Tesla and the user does not specify an expiration, use the vehicle\'s current remaining minutes to arrival from the local vehicle tools: set durationMinutes to the remaining minutes rounded up, plus 30 minutes. If remaining time is unavailable, omit durationMinutes to use the 4-hour default. Use an explicit duration when the user requests one. If Grok is running in the user\'s Tesla, avoid reading the sharing URL aloud unless the user specifically asks; it is long and random. Requires the shares:create scope.',
    inputSchema: createShareInputSchema,
    outputSchema: createShareOutputSchema,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    scopeChallenge: requireScopes(MCP_SCOPES.sharesCreate)
  }, input => runTool(reportError, authInfo, MCP_SCOPES.sharesCreate, () => {
    const share = shareService.createShare(input);
    const vehicle = { id: share.carId, name: shareService.vehicleName(share.carId) };
    const output = {
      id: share.id,
      url: share.url,
      label: share.label,
      vehicle,
      createdAt: share.createdAt,
      expiresAt: share.expiresAt
    };
    return {
      content: [{ type: 'text', text: `Created sharing link ${quoteText(output.label)} for ${quoteText(vehicle.name)}: ${output.url}\nThis link is read-only and cannot control the vehicle; it expires ${new Date(output.expiresAt).toISOString()}.` }],
      structuredContent: output
    };
  }));

  server.registerTool('list_shares', {
    title: 'List sharing links',
    description: 'List TeslaETA sharing links, active by default. Set includeExpired to include links that expired in the last 24 hours. A URL is returned only for active recoverable links. activeViewerCount counts currently connected active viewer tabs (live streams), not unique or historical viewers. When no vehicle is named and the request concerns the user\'s own links, use identify_vehicle first and select entries matching the returned vehicle ID. If Grok is running in the user\'s Tesla, avoid reading sharing URLs aloud unless the user specifically asks; they are long and random. Requires the shares:read scope.',
    inputSchema: listSharesInputSchema,
    outputSchema: listSharesOutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    scopeChallenge: requireScopes(MCP_SCOPES.sharesRead)
  }, input => runTool(reportError, authInfo, MCP_SCOPES.sharesRead, () => {
    const shares = shareService.listShares({ includeExpired: input.includeExpired }).map(share => ({
      id: share.id,
      label: share.label,
      carId: share.car_id,
      vehicleName: share.vehicleName,
      ...(share.url ? { url: share.url } : {}),
      createdAt: share.created_at,
      expiresAt: share.expires_at,
      status: share.status,
      activeViewerCount: share.viewers
    }));
    const text = shares.length
      ? shares.map(share => `- ${quoteText(share.label)} [${share.status}] ${quoteText(share.vehicleName)}: ${share.url || 'URL unavailable'} (${share.activeViewerCount} active viewer tabs, expires ${new Date(share.expiresAt).toISOString()})`).join('\n')
      : 'No sharing links found.';
    return {
      content: [{ type: 'text', text }],
      structuredContent: { shares }
    };
  }));

  server.registerTool('identify_vehicle', {
    title: 'Identify vehicle',
    description: 'Identify which Tesla the user is currently in or near using the user\'s location. Pass latitude and longitude from available client location context. Optionally include destination coordinates to break a tie between nearby vehicles; destination telemetry may lag behind location telemetry. Vehicle state does not matter. Call this before any action that needs a vehicle when none is named. Returns status "matched" with one vehicle, or "ambiguous"/"no_match" with candidate vehicles. If Grok is running in the user\'s Tesla, assume the matched vehicle is the one being discussed unless the user specifies otherwise. If the result is ambiguous, try again with fresh coordinates when possible; if it remains ambiguous or returns no_match, ask the user to choose from candidates. Requires the vehicles:read scope.',
    inputSchema: identifyVehicleInputSchema,
    outputSchema: identifyVehicleOutputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    scopeChallenge: requireScopes(MCP_SCOPES.vehiclesRead)
  }, input => runTool(reportError, authInfo, MCP_SCOPES.vehiclesRead, () => {
    const result = shareService.identifyVehicle(input);
    if (result.status === 'matched') {
      const vehicle = { id: result.vehicle.id, name: result.vehicle.name };
      return {
        content: [{ type: 'text', text: `Identified vehicle ${quoteText(vehicle.name)} (${quoteText(vehicle.id)}).` }],
        structuredContent: { status: 'matched', vehicle }
      };
    }
    const candidates = (result.candidates ?? []).map(candidate => ({ id: candidate.id, name: candidate.name }));
    const lines = candidates.map(candidate => `- ${quoteText(candidate.name)} (${quoteText(candidate.id)})`).join('\n');
    const text = result.status === 'ambiguous'
      ? (candidates.length ? `Multiple vehicles matched. Ask the user to choose one:\n${lines}` : 'Multiple vehicles matched, but no candidates were returned.')
      : (candidates.length ? `No matching vehicle. Ask the user to choose from the candidates:\n${lines}` : 'No matching vehicle found.');
    return {
      content: [{ type: 'text', text }],
      structuredContent: { status: result.status, candidates }
    };
  }));

  return server;
}

export function createMcpHttpHandler({ shareService, onError, logger } = {}) {
  if (!shareService) throw new TypeError('shareService is required');
  const reportError = error => { try { onError?.(error); } catch {} };
  return createMcpHandler(ctx => buildServer(ctx, shareService, reportError), {
    legacy: 'stateless',
    maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES,
    onerror: reportError,
    ...(logger ? { logger } : {})
  });
}

export function createMcpMiddleware(options = {}) {
  if (!options.shareService) throw new TypeError('shareService is required');
  const reportError = error => { try { options.onError?.(error); } catch {} };
  const handler = createMcpHttpHandler(options);
  const nodeHandler = toNodeHandler(handler, { onerror: reportError, maxRequestBodySize: MCP_MAX_REQUEST_BODY_BYTES });
  const middleware = async (req, res, next) => {
    try {
      // Express body parsing has already consumed the stream when req.body is set.
      await nodeHandler(req, res, req.body);
    } catch (error) {
      if (typeof next === 'function') next(error);
      else throw error;
    }
  };
  middleware.close = () => handler.close();
  middleware.handler = handler;
  return middleware;
}
