import { AiConnectorProvider, OAuthRegistrationType } from "@prisma/client";

export type ConnectorAvailability =
  | "AVAILABLE"
  | "MANUAL_SETUP"
  | "UNSUPPORTED_UNTESTED";

export interface AiProviderDefinition {
  providerId: AiConnectorProvider;
  displayName: string;
  shortDescription: string;
  availability: ConnectorAvailability;
  supportedRegistrationTypes: OAuthRegistrationType[];
  setupInstructions: string[];
  externalSetupUrl?: string;
  externalSetupLabel?: string;
  documentationUrl?: string;
}

export const MCP_SCOPES = [
  "mcp:profile:read",
  "mcp:jobs:read",
  "mcp:proposals:read",
] as const;

export type McpScope = (typeof MCP_SCOPES)[number];

export const MCP_READ_ONLY_TOOLS = [
  "get_my_profile",
  "search_available_jobs",
  "get_job_recommendations",
  "analyze_job_match",
  "get_bid_strategy",
  "get_proposal_suggestions",
  "get_my_application_stats",
  "get_market_insights",
] as const;

export type McpReadOnlyTool = (typeof MCP_READ_ONLY_TOOLS)[number];

export interface McpEndpointReachability {
  isHttps: boolean;
  isLocalOrPrivate: boolean;
  isPublicHttps: boolean;
  reason?: string;
}

const PRIVATE_IPV4_REGEX =
  /^(10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|0\.0\.0\.0)$/;

/**
 * Checks whether an MCP endpoint URL is publicly reachable over HTTPS by
 * cloud-hosted AI clients (ChatGPT, Claude), or is local/private/non-HTTPS.
 */
export function inspectMcpEndpointReachability(
  endpointUrl: string
): McpEndpointReachability {
  const trimmed = endpointUrl.trim();
  if (!trimmed) {
    return {
      isHttps: false,
      isLocalOrPrivate: true,
      isPublicHttps: false,
      reason: "MCP endpoint URL is missing.",
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return {
      isHttps: false,
      isLocalOrPrivate: true,
      isPublicHttps: false,
      reason:
        "Relative or invalid MCP endpoint URL cannot be reached by cloud-hosted AI clients.",
    };
  }

  const isHttps = parsed.protocol === "https:";
  const hostname = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  const isLocalOrPrivate =
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname === "::1" ||
    PRIVATE_IPV4_REGEX.test(hostname);

  if (isLocalOrPrivate) {
    return {
      isHttps,
      isLocalOrPrivate: true,
      isPublicHttps: false,
      reason:
        "Localhost and private network URLs are not reachable by cloud-hosted AI clients (ChatGPT / Claude). Deploy to HTTPS or use an HTTPS tunnel.",
    };
  }

  if (!isHttps) {
    return {
      isHttps: false,
      isLocalOrPrivate: false,
      isPublicHttps: false,
      reason:
        "External AI connectors require a public HTTPS endpoint (HTTP is not accepted).",
    };
  }

  return {
    isHttps: true,
    isLocalOrPrivate: false,
    isPublicHttps: true,
  };
}

export const AI_CONNECTOR_REGISTRY: Readonly<Record<AiConnectorProvider, AiProviderDefinition>> = {
  [AiConnectorProvider.CHATGPT]: {
    providerId: AiConnectorProvider.CHATGPT,
    displayName: "ChatGPT",
    shortDescription:
      "Connect your WorkPulse freelancer profile, job search, and application insights to ChatGPT via OAuth 2.1.",
    availability: "MANUAL_SETUP",
    supportedRegistrationTypes: [
      OAuthRegistrationType.CIMD,
      OAuthRegistrationType.DCR,
      OAuthRegistrationType.STATIC,
    ],
    externalSetupUrl: "https://chatgpt.com/settings/plugins",
    externalSetupLabel: "Open ChatGPT Apps",
    setupInstructions: [
      "Open ChatGPT Settings → Apps / Plugins (enable Developer Mode if required by your plan or workspace).",
      "If WorkPulse is not added yet, choose Add / Create custom MCP app and paste your public HTTPS WorkPulse MCP server URL once; if already installed, select it from your installed apps.",
      "Complete WorkPulse OAuth 2.1 sign-in and consent with your freelancer account. Status here updates only after OAuth authorization succeeds.",
    ],
  },
  [AiConnectorProvider.CLAUDE]: {
    providerId: AiConnectorProvider.CLAUDE,
    displayName: "Claude",
    shortDescription:
      "Connect Claude.ai custom connectors to analyze jobs, match scores, and bid strategy.",
    availability: "MANUAL_SETUP",
    supportedRegistrationTypes: [
      OAuthRegistrationType.CIMD,
      OAuthRegistrationType.DCR,
      OAuthRegistrationType.STATIC,
    ],
    externalSetupUrl: "https://claude.ai/settings/connectors",
    externalSetupLabel: "Connect Claude",
    setupInstructions: [
      "Open Claude Settings → Connectors → Add custom connector (on Team/Enterprise plans, an organization admin may need to add it first).",
      "Paste your public HTTPS WorkPulse MCP server URL once.",
      "Complete WorkPulse OAuth 2.1 sign-in and consent with your WorkPulse freelancer account.",
    ],
  },
  [AiConnectorProvider.CUSTOM_MCP]: {
    providerId: AiConnectorProvider.CUSTOM_MCP,
    displayName: "Other MCP Clients",
    shortDescription:
      "Connect any standards-compliant OAuth 2.1 + Streamable HTTP MCP client (not yet individually verified).",
    availability: "UNSUPPORTED_UNTESTED",
    supportedRegistrationTypes: [
      OAuthRegistrationType.CIMD,
      OAuthRegistrationType.DCR,
    ],
    setupInstructions: [
      "Copy the canonical WorkPulse MCP endpoint URL.",
      "Configure your MCP client to use OAuth 2.1 with PKCE (S256) and Resource Indicators (RFC 8707).",
    ],
  },
};

export function getProviderRegistry(): AiProviderDefinition[] {
  return [
    AI_CONNECTOR_REGISTRY[AiConnectorProvider.CHATGPT],
    AI_CONNECTOR_REGISTRY[AiConnectorProvider.CLAUDE],
    AI_CONNECTOR_REGISTRY[AiConnectorProvider.CUSTOM_MCP],
  ];
}

export function getProviderDefinition(
  providerId: AiConnectorProvider
): AiProviderDefinition {
  return AI_CONNECTOR_REGISTRY[providerId];
}

function parseCsvHosts(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(",")
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

function extractHttpsHost(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:") return null;
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Resolves the verified AI provider strictly from server-trusted signals.
 * Never trusts client-supplied `client_name`, query parameters, or self-declared labels.
 * Unknown or unverified clients always default to `CUSTOM_MCP`.
 */
export function resolveVerifiedProvider(params: {
  registrationType: OAuthRegistrationType;
  clientId: string;
  redirectUris: string[];
}): AiConnectorProvider {
  const { registrationType, clientId, redirectUris } = params;

  // 1. Static pre-registered client IDs explicitly configured on the server
  if (registrationType === OAuthRegistrationType.STATIC) {
    const chatgptClientId = process.env.MCP_CHATGPT_CLIENT_ID?.trim();
    const claudeClientId = process.env.MCP_CLAUDE_CLIENT_ID?.trim();

    if (chatgptClientId && clientId === chatgptClientId) {
      return AiConnectorProvider.CHATGPT;
    }
    if (claudeClientId && clientId === claudeClientId) {
      return AiConnectorProvider.CLAUDE;
    }
    return AiConnectorProvider.CUSTOM_MCP;
  }

  // 2. CIMD: Verify the exact hostname of the HTTPS CIMD URL against server-configured hosts
  if (registrationType === OAuthRegistrationType.CIMD) {
    const cimdHost = extractHttpsHost(clientId);
    if (!cimdHost) {
      return AiConnectorProvider.CUSTOM_MCP;
    }

    const chatgptCimdHosts = parseCsvHosts(process.env.MCP_CHATGPT_CIMD_HOSTS);
    const claudeCimdHosts = parseCsvHosts(process.env.MCP_CLAUDE_CIMD_HOSTS);

    if (chatgptCimdHosts.includes(cimdHost)) {
      return AiConnectorProvider.CHATGPT;
    }
    if (claudeCimdHosts.includes(cimdHost)) {
      return AiConnectorProvider.CLAUDE;
    }
    return AiConnectorProvider.CUSTOM_MCP;
  }

  // 3. DCR: Dynamic registrations cannot self-assert ChatGPT/Claude identity
  // (redirect URI hostname alone is not sufficient proof of provider identity).
  if (registrationType === OAuthRegistrationType.DCR && redirectUris.length > 0) {
    return AiConnectorProvider.CUSTOM_MCP;
  }

  return AiConnectorProvider.CUSTOM_MCP;
}
