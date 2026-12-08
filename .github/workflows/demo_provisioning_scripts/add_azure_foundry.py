"""Add the Azure AI Foundry model config and the Swag Assistant's azure-foundry
variation to an existing demo project, without rebuilding it.

DemoBuilder.py deletes the project before it builds, so this creates only the
two new resources from demo_resources.py, plus the variation's tools and
judges, and changes nothing else:

    cd .github/workflows/demo_provisioning_scripts
    python add_azure_foundry.py            # dry run: says what it would do
    python add_azure_foundry.py --apply    # creates them

Reads LD_API_KEY, LD_PROJECT_KEY, DEMO_USER and AZURE_FOUNDRY_DEPLOYMENT
(and AZURE_FOUNDRY_BASE_MODEL, if set) from the environment or .env.
"""
import argparse
import json
import os
import sys

from dotenv import load_dotenv

load_dotenv()

import LDPlatform  # noqa: E402
from demo_resources import AI_CONFIGS, AZURE_FOUNDRY_VARIATION, MODEL_CONFIGS  # noqa: E402

CONFIG_KEY = "swag-assistant"
TOOLS_FROM = "standard"  # the variation whose tool versions the new one takes


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true", help="create the resources (default: dry run)")
    args = parser.parse_args()

    project = os.environ["LD_PROJECT_KEY"]
    if not MODEL_CONFIGS:
        sys.exit("AZURE_FOUNDRY_DEPLOYMENT is not set, so there is nothing to add")
    spec = next(s for s in AI_CONFIGS if s["config"]["config_key"] == CONFIG_KEY)
    variation = next(v for v in spec["variations"] if v["ai_config_version_key"] == AZURE_FOUNDRY_VARIATION)

    ld = LDPlatform.LDPlatform(os.environ["LD_API_KEY"], os.getenv("LD_API_KEY_USER"),
                               os.environ["DEMO_USER"] + "@launchdarkly.com")
    ld.project_key = project

    # The new variation uses the tool versions Standard uses now, so it calls
    # the same tools as Standard.
    res = ld.getrequest(
        "GET",
        f"https://app.launchdarkly.com/api/v2/projects/{project}/ai-configs/{CONFIG_KEY}/variations/{TOOLS_FROM}",
        headers={"Authorization": os.environ["LD_API_KEY"], "LD-API-Version": "beta"})
    res.raise_for_status()
    body = res.json()
    latest = (body.get("items") or [body])[0]
    tools = [{"key": t["key"], "version": t["version"]} for t in latest.get("tools") or []]
    if not tools:
        sys.exit(f"{CONFIG_KEY}/{TOOLS_FROM} has no tools in this project; check before adding the variation")

    model_config = MODEL_CONFIGS[0]
    print(f"Project:      {project}")
    print(f"Model config: {model_config['model_key']} (id {model_config['model_id']}, "
          f"provider {model_config['provider']}, custom {json.dumps(model_config['custom_params'])})")
    print(f"Variation:    {CONFIG_KEY}/{variation['ai_config_version_key']} "
          f"({variation['ai_config_version_name']}), served by no rule")
    print("Tools:        " + ", ".join(f"{t['key']} v{t['version']}" for t in tools))
    print(f"Judges:       {', '.join(j['judgeConfigKey'] for j in spec.get('judges', []))}")
    if not args.apply:
        print("\nDry run. Add --apply to create them.")
        return

    if not ld.create_custom_model_config(**model_config):
        sys.exit("The model config could not be created, so the variation was not added")
    ld.create_ai_config_versions(CONFIG_KEY, **variation)
    ld.patch_variation_tools(CONFIG_KEY, variation["ai_config_version_key"], tools)
    if spec.get("judges"):
        ld.attach_judges_to_variation(CONFIG_KEY, variation["ai_config_version_key"], spec["judges"])
    print("Done. Target a test shopper to azure-foundry to try it.")


if __name__ == "__main__":
    main()
