// The project's explicit delivery choice (see agmsg_delivery_choice_get in
// scripts/lib/daemon-state.sh): lines "<type>\t<project>\t<value>" in
// run/delivery-choice. The "*" marker switches earlier agmsgd choices and
// unconfigured projects to user hooks. Later project choices take priority.
// The Codex desktop channel still uses agmsgd for its idle wake.
import { readFileSync } from "node:fs";
import { join } from "node:path";

export function deliveryPolicy(installRoot, type, project) {
  let text;
  try {
    text = readFileSync(join(installRoot, "run", "delivery-choice"), "utf8");
  } catch {
    return { global: false, choice: "" };
  }
  let choice = "";
  let global = false;
  for (const line of text.split(/\r?\n/)) {
    const [lineType, lineProject, value] = line.split("\t");
    if (lineType !== type) continue;
    if (lineProject === "*" && value === "desktop" && ["codex", "claude-code"].includes(type)) {
      global = true;
      if (!choice || choice === "agmsgd") choice = "desktop";
    } else if (lineProject === project && /^[a-z]+$/.test(value ?? "")) choice = value;
  }
  return { global, choice };
}

export function readDeliveryChoice(installRoot, type, project) {
  return deliveryPolicy(installRoot, type, project).choice;
}

export function optedOutOfAgmsgd(installRoot, type, project) {
  const choice = readDeliveryChoice(installRoot, type, project);
  return choice && choice !== "agmsgd" ? choice : "";
}
