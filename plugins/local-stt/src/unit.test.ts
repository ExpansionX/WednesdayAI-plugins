import { describe, expect, it } from "vitest";
import { launchdLabel, launchdPlist, systemdUnit, type ServiceSpec } from "./unit.ts";

const spec: ServiceSpec = {
  id: "wednesdayai-stt",
  description: "WednesdayAI local speech-to-text (Parakeet)",
  command: ["/usr/bin/node", "/home/me/My Plugins/local-stt/service/main.ts", "--port", "8178"],
  env: { NODE_ENV: "production" },
  memoryMax: "3G",
  logFile: "/home/me/.openclaw/logs/wednesdayai-stt.log",
};

describe("systemdUnit", () => {
  it("renders a user unit with restart, memory limit and quoted paths", () => {
    const unit = systemdUnit(spec, "/home/me");
    expect(unit.path).toBe("/home/me/.config/systemd/user/wednesdayai-stt.service");
    expect(unit.content).toContain(
      'ExecStart=/usr/bin/node "/home/me/My Plugins/local-stt/service/main.ts" --port 8178',
    );
    expect(unit.content).toContain("Restart=on-failure");
    expect(unit.content).toContain("MemoryMax=3G");
    expect(unit.content).toContain("Environment=NODE_ENV=production");
    expect(unit.content).toContain("WantedBy=default.target");
  });

  it("escapes % so systemd does not expand specifiers in paths", () => {
    const unit = systemdUnit({ ...spec, command: ["/usr/bin/node", "/tmp/state%u/main.ts"] }, "/h");
    expect(unit.content).toContain("ExecStart=/usr/bin/node /tmp/state%%u/main.ts");
  });
});

describe("launchdPlist", () => {
  it("renders an agent that restarts after a failure but not a clean stop", () => {
    const plist = launchdPlist({ ...spec, env: { A: "x&y" } }, "/Users/me");
    expect(launchdLabel(spec)).toBe("ai.wednesdayai.stt");
    expect(plist.path).toBe("/Users/me/Library/LaunchAgents/ai.wednesdayai.stt.plist");
    expect(plist.content).toContain(
      "<string>/home/me/My Plugins/local-stt/service/main.ts</string>",
    );
    expect(plist.content).toContain("<key>SuccessfulExit</key>\n    <false/>");
    expect(plist.content).toContain("<string>x&amp;y</string>");
  });
});
