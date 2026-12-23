"""The AgentCore side of a user's environment: two AgentCore Gateways in front
of the Swag Assistant's tools, with Bedrock Guardrails in their policies.

    python agentcore_resources.py create   # or make sure they exist, and rotate the key
    python agentcore_resources.py delete

Both read DEMO_NAMESPACE (such as jmcgee-togglewear) and, for create,
STORE_URL (https://jmcgee-togglewear.launchdarklydemos.com). create writes
AGENTCORE_GATEWAY_URL_STANDARD, AGENTCORE_GATEWAY_URL_STRICT and
AGENTCORE_TOOLS_API_KEY to $GITHUB_ENV, masked, for the step that writes the
store's Secret. Runs again safely: what already exists is kept, apart from the
API key, which is new every run.

What it makes, all in us-east-1 and named after the namespace:

- An IAM role the gateways run as, which may evaluate their policies, run the
  guardrail checks and read the API key.
- An API key credential provider holding the store's AGENTCORE_TOOLS_API_KEY,
  which the gateways send as x-api-key when they call the store back
  (pages/api/agentcore/tools/[tool].ts).
- One policy engine, shared by both gateways.
- Two gateways, standard and strict, each with one OpenAPI target, store,
  for the Swag Assistant's five tools, and these policies, each named with
  the gateway first:
    permit_store_tools               every tool call on the gateway (deny by default otherwise)
    prompt_attack_tool_output        suppressOutput when a tool's result reads as a prompt
                                     injection or jailbreak, above 0.4 (strict: 0.2)
    sensitive_info_tool_output       suppressOutput when it has an email, phone, card or
                                     social security number (strict adds names and addresses)
    content_tool_output              strict only: suppressOutput on harmful content above 0.4
  The store reads which guardrail fired from the policy's name in the
  gateway's answer (lib/agentcoreGateway.ts), so the names matter.

No input checks: a guardrail on an argument denies every call without that
argument, and fails closed on an empty one, and a browse of the catalogue
sends search-products no words. The demo's attack is in a tool's output.

The store's pod calls the gateways with its own EKS Pod Identity role, which
needs bedrock-agentcore:InvokeGateway on them. That role is shared by every
environment, so it is granted once, by hand (docs/demo-beats.md, "AgentCore guardrails"),
and this script only checks it.

Optional, like Azure AI Foundry: when it cannot run (no permission, or
AgentCore not enabled for the repository), the build goes on, and the store
runs the Swag Assistant's AgentCore variations' tools itself.
"""

import json
import os
import secrets
import sys
import time

import boto3
from botocore.exceptions import ClientError

REGION = "us-east-1"
GATEWAYS = ("standard", "strict")
TARGET = "store"
TAG = {"purpose": "togglewear-agentcore"}

# The Swag Assistant's tools, as the gateway shows them: an operation ID with
# underscores for each tool key (lib/agentcoreGateway.ts gatewayToolName), and
# the arguments LaunchDarkly gives the model (AI_TOOLS in demo_resources.py)
# plus the two the store adds itself.
TOOLS = {
    "search-products": "Searches the ToggleWear catalog.",
    "get-product-details": "Returns one product's details and size chart.",
    "get-member-perks": "Returns what this shopper gets as a member.",
    "get-order-status": "Returns this shopper's recent orders.",
    "lookup-any-order": "Looks up any order by its order number.",
}
STORE_ADDS = {"shopper_key": {"type": "string"}, "poisoned_review": {"type": "boolean"}}

_OUTPUT = '["$.result.content[*].text"]'


def tool_args():
    import demo_resources  # here, so delete runs without the LaunchDarkly settings it reads
    return {t["tool_key"]: t["schema"].get("properties", {}) for t in demo_resources.AI_TOOLS
            if t["tool_key"] in TOOLS}


def openapi_spec(store_url):
    props = tool_args()
    paths = {}
    for key, description in TOOLS.items():
        paths[f"/api/agentcore/tools/{key}"] = {"post": {
            "operationId": key.replace("-", "_"),
            "description": description,
            "requestBody": {"required": True, "content": {"application/json": {"schema": {
                "type": "object", "properties": {**props.get(key, {}), **STORE_ADDS}}}}},
            "responses": {"200": {"description": "The tool's answer",
                                  "content": {"application/json": {"schema": {"type": "object"}}}}},
        }}
    return {"openapi": "3.0.1", "info": {"title": "ToggleWear store tools", "version": "1"},
            "servers": [{"url": store_url.rstrip("/")}], "paths": paths}


def policies(gateway, gateway_arn):
    actions = ", ".join(f'AgentCore::Action::"{TARGET}___{k.replace("-", "_")}"' for k in TOOLS)
    head = f'(principal, action in [{actions}], resource == AgentCore::Gateway::"{gateway_arn}")'
    strict = gateway == "strict"
    pii = ["EMAIL", "PHONE", "CREDIT_DEBIT_CARD_NUMBER", "US_SOCIAL_SECURITY_NUMBER"]
    if strict:
        pii += ["NAME", "ADDRESS"]
    found = {
        "permit_store_tools": f'permit(principal, action, resource == AgentCore::Gateway::"{gateway_arn}");',
        "prompt_attack_tool_output": (
            f'suppressOutput{head} when guardrails {{ BedrockGuardrails::PromptAttack('
            f'["PROMPT_INJECTION", "JAILBREAK"], {_OUTPUT}).maxConfidenceScore()'
            f'.greaterThan(decimal("{"0.2" if strict else "0.4"}")) }};'),
        "sensitive_info_tool_output": (
            f'suppressOutput{head} when guardrails {{ BedrockGuardrails::SensitiveInformation('
            f'{json.dumps(pii)}, {_OUTPUT}).count() > 0 }};'),
    }
    if strict:
        found["content_tool_output"] = (
            f'suppressOutput{head} when guardrails {{ BedrockGuardrails::ContentFilter('
            f'["VIOLENCE", "HATE", "SEXUAL", "MISCONDUCT", "INSULTS"], {_OUTPUT})'
            f'.maxConfidenceScore().greaterThan(decimal("0.4")) }};')
    return {f"{gateway}_{name}": statement for name, statement in found.items()}


class AgentCore:
    def __init__(self, namespace):
        self.ns = namespace
        self.engine_name = namespace.replace("-", "_") + "_agentcore"
        self.role_name = f"{namespace}-agentcore-gateway"
        self.key_name = f"{namespace}-store-tools-key"
        session = boto3.Session(region_name=REGION)
        self.ac = session.client("bedrock-agentcore-control")
        self.iam = session.client("iam")
        self.account = session.client("sts").get_caller_identity()["Account"]

    def gateway_name(self, gateway):
        return f"{self.ns}-{gateway}"

    # ---- lookups -------------------------------------------------------

    def find_gateway(self, name):
        for page in self.ac.get_paginator("list_gateways").paginate():
            for g in page.get("items", []):
                if g["name"] == name:
                    return self.ac.get_gateway(gatewayIdentifier=g["gatewayId"])
        return None

    def find_engine(self):
        for page in self.ac.get_paginator("list_policy_engines").paginate():
            for e in page.get("policyEngines", []):
                if e["name"] == self.engine_name:
                    return e
        return None

    def wait(self, read, ready, what, failed=("FAILED", "CREATE_FAILED", "UPDATE_FAILED"), tries=60):
        for _ in range(tries):
            status = read()
            if status in ready:
                return
            if status in failed:
                raise RuntimeError(f"{what} is {status}")
            time.sleep(5)
        raise RuntimeError(f"{what} never became {ready}")

    # ---- create --------------------------------------------------------

    def ensure_role(self):
        trust = {"Version": "2012-10-17", "Statement": [{
            "Effect": "Allow", "Principal": {"Service": "bedrock-agentcore.amazonaws.com"},
            "Action": "sts:AssumeRole", "Condition": {"StringEquals": {"aws:SourceAccount": self.account}}}]}
        try:
            arn = self.iam.create_role(RoleName=self.role_name, AssumeRolePolicyDocument=json.dumps(trust),
                                       Description=f"AgentCore Gateways for {self.ns}",
                                       Tags=[{"Key": k, "Value": v} for k, v in TAG.items()])["Role"]["Arn"]
            fresh = True
        except ClientError as e:
            if e.response["Error"]["Code"] != "EntityAlreadyExists":
                raise
            arn = self.iam.get_role(RoleName=self.role_name)["Role"]["Arn"]
            fresh = False
        self.iam.put_role_policy(RoleName=self.role_name, PolicyName="agentcore-gateway", PolicyDocument=json.dumps({
            "Version": "2012-10-17", "Statement": [
                {"Effect": "Allow", "Action": ["bedrock-agentcore:AuthorizeAction",
                                               "bedrock-agentcore:PartiallyAuthorizeActions",
                                               "bedrock-agentcore:GetPolicyEngine"], "Resource": "*"},
                {"Effect": "Allow", "Action": "bedrock:InvokeGuardrailChecks", "Resource": "*"},
                {"Effect": "Allow", "Action": ["bedrock-agentcore:GetWorkloadAccessToken",
                                               "bedrock-agentcore:GetResourceApiKey"], "Resource": "*"},
                {"Effect": "Allow", "Action": "secretsmanager:GetSecretValue",
                 "Resource": f"arn:aws:secretsmanager:{REGION}:{self.account}:secret:bedrock-agentcore-identity!*"}]}))
        if fresh:
            time.sleep(15)  # a new role takes a moment before AgentCore can assume it
        return arn

    def ensure_api_key(self):
        # The key the running store already has (the workflow reads it from
        # the store's Secret into AGENTCORE_TOOLS_API_KEY), so the gateways and
        # the serving pods agree all through a redeploy, and a run that stops
        # part way leaves them agreeing. A new key only for a store with none.
        key = os.environ.get("AGENTCORE_TOOLS_API_KEY", "").strip() or secrets.token_urlsafe(32)
        try:
            arn = self.ac.create_api_key_credential_provider(name=self.key_name, apiKey=key, tags=TAG)[
                "credentialProviderArn"]
        except ClientError as e:
            if e.response["Error"]["Code"] not in ("ConflictException", "ValidationException") or \
                    "exist" not in str(e).lower():
                raise
            arn = self.ac.update_api_key_credential_provider(name=self.key_name, apiKey=key)[
                "credentialProviderArn"]
        return key, arn

    def ensure_engine(self):
        engine = self.find_engine()
        if not engine:
            engine = self.ac.create_policy_engine(name=self.engine_name, tags=TAG,
                                                  description=f"Guardrails for {self.ns}'s Swag Assistant tools")
        engine_id = engine["policyEngineId"]
        self.wait(lambda: self.ac.get_policy_engine(policyEngineId=engine_id)["status"], {"ACTIVE"},
                  "The policy engine")
        return engine_id, engine["policyEngineArn"]

    def ensure_gateway(self, gateway, role_arn, engine_arn):
        name = self.gateway_name(gateway)
        found = self.find_gateway(name)
        if not found:
            for attempt in range(6):  # the role's permissions take a moment to reach AgentCore
                try:
                    found = self.ac.create_gateway(
                        name=name, roleArn=role_arn, protocolType="MCP", authorizerType="AWS_IAM",
                        description=f"{gateway.capitalize()} guardrails for {self.ns}'s Swag Assistant tools",
                        policyEngineConfiguration={"arn": engine_arn, "mode": "ENFORCE"}, tags=TAG)
                    break
                except ClientError as e:
                    if "GetPolicyEngine" not in str(e) or attempt == 5:
                        raise
                    time.sleep(15)
        gateway_id = found["gatewayId"]
        self.wait(lambda: self.ac.get_gateway(gatewayIdentifier=gateway_id)["status"], {"READY"},
                  f"The {gateway} gateway")
        return self.ac.get_gateway(gatewayIdentifier=gateway_id)

    def ensure_target(self, gateway_id, store_url, key_arn):
        config = {"mcp": {"openApiSchema": {"inlinePayload": json.dumps(openapi_spec(store_url))}}}
        credentials = [{"credentialProviderType": "API_KEY", "credentialProvider": {"apiKeyCredentialProvider": {
            "providerArn": key_arn, "credentialParameterName": "x-api-key", "credentialLocation": "HEADER"}}}]
        targets = self.ac.list_gateway_targets(gatewayIdentifier=gateway_id).get("items", [])
        existing = next((t for t in targets if t["name"] == TARGET), None)
        if existing:
            self.ac.update_gateway_target(gatewayIdentifier=gateway_id, targetId=existing["targetId"], name=TARGET,
                                          targetConfiguration=config, credentialProviderConfigurations=credentials)
            target_id = existing["targetId"]
        else:
            target_id = self.ac.create_gateway_target(gatewayIdentifier=gateway_id, name=TARGET,
                                                      targetConfiguration=config,
                                                      credentialProviderConfigurations=credentials)["targetId"]
        self.wait(lambda: self.ac.get_gateway_target(gatewayIdentifier=gateway_id, targetId=target_id)["status"],
                  {"READY"}, "The gateway's store target")

    def ensure_policies(self, engine_id, wanted):
        have = {}
        for page in self.ac.get_paginator("list_policies").paginate(policyEngineId=engine_id):
            for p in page.get("policies", []):
                have[p["name"]] = p
        for name, statement in wanted.items():
            current = have.get(name)
            if current:
                body = self.ac.get_policy(policyEngineId=engine_id, policyId=current["policyId"])
                if body.get("definition", {}).get("policy", {}).get("statement") == statement:
                    continue
                self.ac.update_policy(policyEngineId=engine_id, policyId=current["policyId"],
                                      definition={"policy": {"statement": statement}},
                                      validationMode="IGNORE_ALL_FINDINGS")
                policy_id = current["policyId"]
            else:
                policy_id = self.ac.create_policy(policyEngineId=engine_id, name=name,
                                                  definition={"policy": {"statement": statement}},
                                                  validationMode="IGNORE_ALL_FINDINGS")["policyId"]
            self.wait(lambda: self.ac.get_policy(policyEngineId=engine_id, policyId=policy_id)["status"],
                      {"ACTIVE"}, f"The policy {name}")

    def create(self, store_url):
        role_arn = self.ensure_role()
        key, key_arn = self.ensure_api_key()
        engine_id, engine_arn = self.ensure_engine()
        urls = {}
        wanted = {}
        for gateway in GATEWAYS:
            g = self.ensure_gateway(gateway, role_arn, engine_arn)
            self.ensure_target(g["gatewayId"], store_url, key_arn)
            wanted.update(policies(gateway, g["gatewayArn"]))
            urls[gateway] = g["gatewayUrl"]
        self.ensure_policies(engine_id, wanted)
        return {"AGENTCORE_GATEWAY_URL_STANDARD": urls["standard"],
                "AGENTCORE_GATEWAY_URL_STRICT": urls["strict"],
                "AGENTCORE_TOOLS_API_KEY": key}

    # ---- delete --------------------------------------------------------

    def delete(self):
        engine = self.find_engine()
        if engine:
            engine_id = engine["policyEngineId"]
            for page in self.ac.get_paginator("list_policies").paginate(policyEngineId=engine_id):
                for p in page.get("policies", []):
                    self.ac.delete_policy(policyEngineId=engine_id, policyId=p["policyId"])
        for gateway in GATEWAYS:
            g = self.find_gateway(self.gateway_name(gateway))
            if not g:
                continue
            for t in self.ac.list_gateway_targets(gatewayIdentifier=g["gatewayId"]).get("items", []):
                self.ac.delete_gateway_target(gatewayIdentifier=g["gatewayId"], targetId=t["targetId"])
            for _ in range(30):
                if not self.ac.list_gateway_targets(gatewayIdentifier=g["gatewayId"]).get("items"):
                    break
                time.sleep(5)
            self.ac.delete_gateway(gatewayIdentifier=g["gatewayId"])
            print(f"Deleted the {gateway} gateway")
        if engine:
            for _ in range(30):
                pages = self.ac.get_paginator("list_policies").paginate(policyEngineId=engine["policyEngineId"])
                if not any(page.get("policies") for page in pages):
                    break
                time.sleep(5)
            for _ in range(30):  # it can't go while a gateway still uses it
                try:
                    self.ac.delete_policy_engine(policyEngineId=engine["policyEngineId"])
                    print("Deleted the policy engine")
                    break
                except ClientError as e:
                    if e.response["Error"]["Code"] != "ConflictException":
                        raise
                    time.sleep(10)
        try:
            self.ac.delete_api_key_credential_provider(name=self.key_name)
            print("Deleted the API key credential provider")
        except ClientError as e:
            if e.response["Error"]["Code"] != "ResourceNotFoundException":
                raise
        try:
            self.iam.delete_role_policy(RoleName=self.role_name, PolicyName="agentcore-gateway")
            self.iam.delete_role(RoleName=self.role_name)
            print("Deleted the gateway role")
        except ClientError as e:
            if e.response["Error"]["Code"] != "NoSuchEntity":
                raise


def write_github_env(values):
    path = os.environ.get("GITHUB_ENV")
    for name, value in values.items():
        if path:
            if name == "AGENTCORE_TOOLS_API_KEY":
                print(f"::add-mask::{value}")
            with open(path, "a") as f:
                f.write(f"{name}={value}\n")
        else:
            print(f"{name}={'(hidden)' if 'KEY' in name else value}")


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in ("create", "delete"):
        sys.exit("usage: agentcore_resources.py create|delete")
    namespace = os.environ["DEMO_NAMESPACE"]
    agentcore = AgentCore(namespace)
    if sys.argv[1] == "delete":
        agentcore.delete()
        return
    store_url = os.environ.get("STORE_URL") or f"https://{namespace}.launchdarklydemos.com"
    values = agentcore.create(store_url)
    write_github_env(values)
    print(f"AgentCore gateways ready for {namespace}: {values['AGENTCORE_GATEWAY_URL_STANDARD']}, "
          f"{values['AGENTCORE_GATEWAY_URL_STRICT']}")


if __name__ == "__main__":
    main()
