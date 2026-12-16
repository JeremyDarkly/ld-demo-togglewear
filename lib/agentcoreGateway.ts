import { createHash, createHmac, type Hash, type Hmac } from "node:crypto";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { SignatureV4 } from "@smithy/signature-v4";

// The Swag Assistant's tools, called through an Amazon Bedrock AgentCore
// Gateway rather than in the store, when the variation serving the shopper
// names a gateway in model.custom.agentcore_gateway. The gateway's policy
// engine runs Bedrock Guardrails on each call's input and output, outside
// the store's code, and blocks what they catch: a prompt injection in a
// product's description, another shopper's address in a result.
//
// The gateway calls the store back for the tool's answer, at
// /api/agentcore/tools/[tool] (an OpenAPI target with an API key), so the
// tools behave the same either way; only the guardrails are added. Each
// user's build makes two gateways, standard and strict, which differ only
// in their guardrail policies (agentcore_resources.py), and the variation
// picks one, so a stricter guardrail can be rolled out like any change.
//
// Without the gateway's URL in the environment, a variation that names one
// runs its tools in the store, as every other variation does.

export const GATEWAYS = ["standard", "strict"] as const;
export type GatewayName = (typeof GATEWAYS)[number];

// The gateway's MCP target, and the prefix the gateway puts on its tools.
export const GATEWAY_TARGET = "store";

const URL_ENV: Record<GatewayName, string> = {
  standard: "AGENTCORE_GATEWAY_URL_STANDARD",
  strict: "AGENTCORE_GATEWAY_URL_STRICT",
};

// The gateway a variation names, or null for none.
export function gatewayOf(custom: Record<string, unknown> | undefined): GatewayName | null {
  const name = custom?.agentcore_gateway;
  return typeof name === "string" && (GATEWAYS as readonly string[]).includes(name)
    ? (name as GatewayName)
    : null;
}

// Its MCP endpoint, or null when this store has none.
export function gatewayUrlFor(name: GatewayName): string | null {
  const url = process.env[URL_ENV[name]]?.trim();
  return url ? url : null;
}

// LaunchDarkly's tool keys have hyphens; the gateway's tool names, which
// come from the OpenAPI operation IDs, have underscores.
export function gatewayToolName(toolKey: string): string {
  return `${GATEWAY_TARGET}___${toolKey.replace(/-/g, "_")}`;
}

// What a guardrail block looked like, read from the gateway's answer. The
// gateway names the policy that fired, and the policies are named for what
// they check (agentcore_resources.py), so the store can say which guardrail
// it was: a prompt attack, sensitive information or harmful content. A
// denial by a policy with none of those prefixes is "policy".
export type GuardrailKind = "prompt-attack" | "sensitive-information" | "content" | "policy";

export type GuardrailBlock = {
  kind: GuardrailKind;
  // input when the gateway refused the call, output when it withheld the
  // tool's answer.
  stage: "input" | "output";
  policy: string;
};

const KIND_PREFIXES: [string, GuardrailKind][] = [
  ["prompt_attack", "prompt-attack"],
  ["sensitive_info", "sensitive-information"],
  ["content", "content"],
];

// The gateway's code for both an input denial ("Tool Execution Denied: ...")
// and a withheld output ("Output blocked by policy: ..."). On a real gateway
// both come back as a JSON-RPC error with this code, the output one with
// HTTP 403.
const POLICY_ERROR_CODE = -32002;

export function blockOf(error: unknown): GuardrailBlock | null {
  if (!error || typeof error !== "object") return null;
  const { code, message } = error as { code?: unknown; message?: unknown };
  if (code !== POLICY_ERROR_CODE || typeof message !== "string") return null;
  const stage = message.startsWith("Output blocked by policy")
    ? "output"
    : message.startsWith("Tool Execution Denied")
      ? "input"
      : null;
  if (!stage) return null;
  // "... denied due to suppress_details_injection-qd6vzph91m]": the policy's
  // ID, its name with a suffix of ten characters.
  const id = message.match(/denied due to ([A-Za-z0-9_]+-[a-z0-9_]{10})/)?.[1] ?? "";
  const policy = id.replace(/-[a-z0-9_]{10}$/, "");
  const kind = KIND_PREFIXES.find(([prefix]) => policy.includes(prefix))?.[1] ?? "policy";
  return { kind, stage, policy };
}

export class GatewayError extends Error {}

export type GatewayAnswer = { blocked: false; text: string } | { blocked: true; block: GuardrailBlock };

// node:crypto in the shape SignatureV4 wants, an HMAC when it gives a key.
type SourceData = string | ArrayBuffer | ArrayBufferView;

function bytes(data: SourceData): string | Uint8Array {
  if (typeof data === "string") return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

class Sha256 {
  private hash: Hash | Hmac;
  constructor(secret?: SourceData) {
    this.hash = secret ? createHmac("sha256", bytes(secret)) : createHash("sha256");
  }
  update(data: SourceData) {
    this.hash.update(bytes(data));
  }
  async digest() {
    return new Uint8Array(this.hash.digest());
  }
}

type Sign = (url: URL, body: string) => Promise<Record<string, string>>;

let signer: SignatureV4 | null = null;

// SigV4 with the pod's own AWS credentials (its EKS Pod Identity role),
// which need bedrock-agentcore:InvokeGateway on the gateway.
const sigV4: Sign = async (url, body) => {
  const region = url.hostname.match(/\.([a-z0-9-]+)\.amazonaws\.com$/)?.[1] ?? process.env.AWS_REGION ?? "us-east-1";
  signer ??= new SignatureV4({
    service: "bedrock-agentcore",
    region,
    credentials: defaultProvider(),
    sha256: Sha256,
  });
  const signed = await signer.sign({
    method: "POST",
    protocol: url.protocol,
    hostname: url.hostname,
    path: url.pathname,
    headers: {
      host: url.hostname,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body,
  });
  return signed.headers as Record<string, string>;
};

const TIMEOUT_MS = 20_000;

// One tool call through the gateway: its answer as text, as the store's own
// tools hand it to the model, or the guardrail block that stopped it. Any
// other failure (the gateway unreachable, the tool itself failing) throws a
// GatewayError, which the caller treats as a failed tool call.
export async function callGatewayTool(
  gatewayUrl: string,
  toolKey: string,
  args: Record<string, unknown>,
  { fetchImpl = fetch, sign = sigV4 }: { fetchImpl?: typeof fetch; sign?: Sign } = {},
): Promise<GatewayAnswer> {
  const url = new URL(gatewayUrl);
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: gatewayToolName(toolKey), arguments: args },
  });
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "POST",
      headers: await sign(url, body),
      body,
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (err) {
    throw new GatewayError(`The AgentCore gateway could not be reached: ${(err as Error).message}`);
  }

  const raw = await response.text();
  let payload: { result?: { isError?: boolean; content?: { type?: string; text?: string }[] }; error?: unknown };
  try {
    payload = JSON.parse(raw);
  } catch {
    throw new GatewayError(`The AgentCore gateway answered ${response.status} with no JSON: ${raw.slice(0, 200)}`);
  }

  if (payload.error) {
    const block = blockOf(payload.error);
    if (block) return { blocked: true, block };
    throw new GatewayError(`The AgentCore gateway answered with an error: ${JSON.stringify(payload.error).slice(0, 300)}`);
  }
  // A policy block can come with a 403, so the status is checked only once
  // the error has been read. Anything else that isn't a 2xx with a JSON-RPC
  // result, such as AWS's own {"message":"Forbidden"}, is a failed call, not
  // an empty answer.
  if (!response.ok) {
    throw new GatewayError(`The AgentCore gateway answered ${response.status}: ${raw.slice(0, 200)}`);
  }
  const result = payload.result;
  if (!result || typeof result !== "object" || (result.content !== undefined && !Array.isArray(result.content))) {
    throw new GatewayError(`The AgentCore gateway answered with no tool result: ${raw.slice(0, 200)}`);
  }
  const text = (result.content ?? [])
    .filter((c) => c.type === "text" && typeof c.text === "string")
    .map((c) => c.text)
    .join("\n");
  if (result.isError) {
    throw new GatewayError(`The tool failed behind the AgentCore gateway: ${text.slice(0, 300)}`);
  }
  return { blocked: false, text };
}
