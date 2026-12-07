import { describe, expect, it } from "vitest";
import { parseGoalCompletionVerificationText } from "../src/tools/target.js";

describe("goal target contracts", () => {
  it("parses completion verification from fenced json responses", () => {
    expect(
      parseGoalCompletionVerificationText(
        '```json\n{"nextAction":"Run pnpm test","passed":false,"reason":"Missing evidence"}\n```',
      ),
    ).toEqual({
      nextAction: "Run pnpm test",
      passed: false,
      reason: "Missing evidence",
    });
  });

  it("parses completion verification when a fenced response is json-string encoded", () => {
    expect(
      parseGoalCompletionVerificationText(
        JSON.stringify(
          '```json\n{"nextAction":"","passed":true,"reason":"All requirements are complete."}\n```',
        ),
      ),
    ).toEqual({
      passed: true,
      reason: "All requirements are complete.",
    });
  });

  it("normalizes the blocked decision without promoting a user action to work", () => {
    expect(parseGoalCompletionVerificationText(
      '{"outcome":"blocked","requiredFrom":"external","reason":"Device offline","nextAction":"Repeat the check"}',
      { requireVerdict: true },
    )).toEqual({ passed: false, reason: "Device offline", blockedBy: "external" });
  });

  it.each([
    "done",
    '{"outcome":"continue","reason":"Tests missing"}',
    '{"outcome":"blocked","reason":"Device offline"}',
    '{"outcome":"complete","reason":""}',
  ])("rejects invalid live verdicts: %s", (text) => {
    expect(() => parseGoalCompletionVerificationText(text, { requireVerdict: true }))
      .toThrow("The completion verifier did not return a valid verdict.");
  });

  it("treats malformed verifier json as passed fail-open", () => {
    expect(
      parseGoalCompletionVerificationText(
        '```json\n{"passed": true, "reason": "目标"继续修环境和做完所有开发"已全部完成。", "nextAction": ""}\n```',
      ),
    ).toEqual({
      passed: true,
      reason: "The completion verifier did not return valid JSON.",
    });
  });

  it("treats non-json verifier text as passed fail-open", () => {
    expect(parseGoalCompletionVerificationText("done")).toEqual({
      passed: true,
      reason: "The completion verifier did not return valid JSON.",
    });
  });
});
