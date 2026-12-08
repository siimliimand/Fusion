import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const piSource = () => readFileSync(join(process.cwd(), "src/pi.ts"), "utf8");

/*
 * FNXC:VerificationFileStagger 2026-11-12-22:13:
 * Structural code-construct guard for the KB-052 session-bash composition: the
 * verification-stagger wrapper must sit BETWEEN the bash-containment floor and the rtk
 * rewrite in pi.ts's wrapper chain, so it classifies the FINAL post-rewrite command
 * string (the rewrite forwards its rewritten command to inner layers) while containment
 * remains the innermost floor — mirroring the pi-mcp-session-tools.test.ts source-contains
 * precedent. Asserts call-site ordering only; never comment text.
 */
describe("pi verification stagger composition", () => {
  it("composes the stagger wrapper between containment and the rtk rewrite", () => {
    const source = piSource();
    const containmentCall = source.indexOf("wrapToolsWithBashContainment(toolChainStart)");
    const staggerCall = source.indexOf("wrapToolsWithVerificationStagger(toolsWithContainment");
    const rtkCall = source.indexOf("wrapToolsWithRtkRewrite(toolsWithVerificationStagger)");

    expect(containmentCall).toBeGreaterThan(-1);
    expect(staggerCall).toBeGreaterThan(-1);
    expect(rtkCall).toBeGreaterThan(-1);
    expect(staggerCall).toBeGreaterThan(containmentCall);
    expect(rtkCall).toBeGreaterThan(staggerCall);
  });

  it("wires task attribution, worktree normalization base, and a pi log adapter", () => {
    const source = piSource();
    expect(source).toContain("taskId: options.taskId");
    expect(source).toContain("worktreePath: boundaryContext.worktreePath");
    expect(source).toContain("wrapToolsWithVerificationStagger(toolsWithContainment, {");
  });
});
