"""Add the AgentCore demo's LaunchDarkly resources to an existing demo project,
without rebuilding it: the AgentCore Guardrail Blocked metric, the
lookup-any-order tool, and the Swag Assistant's four AgentCore variations,
with their tools and judges. Nothing else in the project changes.

    cd .github/workflows/demo_provisioning_scripts
    python add_agentcore.py            # dry run: says what it would do
    python add_agentcore.py --apply    # creates them

Reads LD_API_KEY, LD_PROJECT_KEY and DEMO_USER from the environment or .env.
The gateways themselves are agentcore_resources.py's.
"""
import argparse
import json
import os
import sys

from dotenv import load_dotenv

load_dotenv()

import LDPlatform  # noqa: E402
from demo_resources import AI_CONFIGS, AI_TOOLS, METRICS  # noqa: E402

CONFIG_KEY = "swag-assistant"
TOOLS_FROM = "standard"  # the variation whose tool versions the new ones take
VARIATIONS = ["standard-agentcore", "standard-agentcore-strict", "concierge-pro", "support-lookup"]
METRIC_KEY = "agentcore-guardrail-blocked"
TOOL_KEY = "lookup-any-order"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true", help="create the resources (default: dry run)")
    args = parser.parse_args()

    project = os.environ["LD_PROJECT_KEY"]
    spec = next(s for s in AI_CONFIGS if s["config"]["config_key"] == CONFIG_KEY)
    variations = [v for v in spec["variations"] if v["ai_config_version_key"] in VARIATIONS]
    metric = next(m for m in METRICS if m["metric_key"] == METRIC_KEY)
    tool = next(t for t in AI_TOOLS if t["tool_key"] == TOOL_KEY)

    ld = LDPlatform.LDPlatform(os.environ["LD_API_KEY"], os.getenv("LD_API_KEY_USER"),
                               os.environ["DEMO_USER"] + "@launchdarkly.com")
    ld.project_key = project

    # The new variations call the same tool versions Standard does now.
    res = ld.getrequest(
        "GET",
        f"https://app.launchdarkly.com/api/v2/projects/{project}/ai-configs/{CONFIG_KEY}/variations/{TOOLS_FROM}",
        headers={"Authorization": os.environ["LD_API_KEY"], "LD-API-Version": "beta"})
    res.raise_for_status()
    body = res.json()
    latest = (body.get("items") or [body])[0]
    versions = {t["key"]: t["version"] for t in latest.get("tools") or []}
    if not versions:
        sys.exit(f"{CONFIG_KEY}/{TOOLS_FROM} has no tools in this project; check before adding the variations")

    print(f"Project:    {project}")
    print(f"Metric:     {METRIC_KEY}")
    print(f"Tool:       {TOOL_KEY}")
    for v in variations:
        tools = v.get("tools") or spec["tools"]
        print(f"Variation:  {CONFIG_KEY}/{v['ai_config_version_key']} ({v['ai_config_version_name']}), "
              f"gateway {v['model'].get('custom', {}).get('agentcore_gateway')}, tools {', '.join(tools)}")
    print(f"Judges:     {', '.join(j['judgeConfigKey'] for j in spec.get('judges', []))}")
    if not args.apply:
        print("\nDry run. Add --apply to create them.")
        return

    ld.create_metric(**metric)
    response = ld.create_ai_tool(**tool)
    try:
        versions[TOOL_KEY] = json.loads(response.text).get("version", 1)
    except (json.JSONDecodeError, AttributeError):
        versions[TOOL_KEY] = 1
    for v in variations:
        v = dict(v)
        tools = v.pop("tools", None) or spec["tools"]
        ld.create_ai_config_versions(CONFIG_KEY, **v)
        ld.patch_variation_tools(CONFIG_KEY, v["ai_config_version_key"],
                                 [{"key": t, "version": versions.get(t, 1)} for t in tools])
        if spec.get("judges"):
            ld.attach_judges_to_variation(CONFIG_KEY, v["ai_config_version_key"], spec["judges"])
    print("Done. Target a test shopper to standard-agentcore to try it.")


if __name__ == "__main__":
    main()
