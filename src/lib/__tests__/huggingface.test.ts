import { describe, expect, it } from "vitest";
import { HF_ERRORS, hfProblemMessage, parseHfProblem, signInFailureMessage } from "@/lib/huggingface";

describe("parseHfProblem", () => {
  it("is null for anything that is not an account problem", () => {
    expect(parseHfProblem("Download failed with status: 500 Internal Server Error")).toBeNull();
    expect(parseHfProblem(new Error("Download cancelled"))).toBeNull();
    expect(parseHfProblem(undefined)).toBeNull();
    // A sign-in outcome is not a problem with a file.
    expect(parseHfProblem(HF_ERRORS.denied)).toBeNull();
  });

  it("reads each problem, from a string or an Error", () => {
    expect(parseHfProblem("hf:sign-in-required")).toEqual({ kind: "sign-in-required" });
    expect(parseHfProblem(new Error("hf:rate-limited 240"))).toEqual({ kind: "rate-limited", seconds: 240 });
    expect(parseHfProblem("hf:access-required https://huggingface.co/google/gemma-4-it")).toEqual({
      kind: "access-required",
      url: "https://huggingface.co/google/gemma-4-it",
    });
  });

  it("finds the problem inside a sentence a caller wrapped it in", () => {
    expect(parseHfProblem("Download failed: hf:rate-limited 12")).toEqual({ kind: "rate-limited", seconds: 12 });
  });

  it("treats a missing or nonsense wait as unknown", () => {
    expect(parseHfProblem("hf:rate-limited")).toEqual({ kind: "rate-limited", seconds: 0 });
    expect(parseHfProblem("hf:rate-limited soon")).toEqual({ kind: "rate-limited", seconds: 0 });
    expect(parseHfProblem("hf:rate-limited -5")).toEqual({ kind: "rate-limited", seconds: 0 });
  });

  it("offers a page to open only when it really is on Hugging Face", () => {
    const url = (detail: string) => {
      const problem = parseHfProblem(`hf:access-required ${detail}`);
      return problem?.kind === "access-required" ? problem.url : "not parsed";
    };
    expect(url("https://huggingface.co/meta/llama")).toBe("https://huggingface.co/meta/llama");
    expect(url("http://huggingface.co/meta/llama")).toBeNull();
    expect(url("https://huggingface.co.evil.example/meta/llama")).toBeNull();
    expect(url("https://evil.example/huggingface.co/x")).toBeNull();
    expect(url("javascript:alert(1)")).toBeNull();
    expect(url("")).toBeNull();
  });
});

describe("hfProblemMessage", () => {
  const OUT = { configured: true, signedIn: false };
  const IN = { configured: true, signedIn: true };
  /** A build without an OAuth client ID: nobody can sign in. */
  const NO_SIGN_IN = { configured: false, signedIn: false };

  it("says what to do about each problem", () => {
    expect(hfProblemMessage({ kind: "sign-in-required" }, OUT)).toMatch(/needs a Hugging Face account\. Sign in/);
    expect(hfProblemMessage({ kind: "access-required", url: null }, IN)).toMatch(/has not been given access/);
  });

  it("rounds the wait up to whole minutes and never says zero", () => {
    expect(hfProblemMessage({ kind: "rate-limited", seconds: 61 }, IN)).toMatch(/in 2 min/);
    expect(hfProblemMessage({ kind: "rate-limited", seconds: 5 }, IN)).toMatch(/in 1 min/);
    expect(hfProblemMessage({ kind: "rate-limited", seconds: 0 }, IN)).toMatch(/a few minutes/);
  });

  it("mentions signing in only to someone who is not signed in", () => {
    expect(hfProblemMessage({ kind: "rate-limited", seconds: 60 }, OUT)).toMatch(/Signing in raises the limit/);
    expect(hfProblemMessage({ kind: "rate-limited", seconds: 60 }, IN)).not.toMatch(/Signing in/);
  });

  it("never tells somebody to sign in where the build cannot", () => {
    const needed = hfProblemMessage({ kind: "sign-in-required" }, NO_SIGN_IN);
    expect(needed).toMatch(/needs a Hugging Face account/);
    expect(needed).toMatch(/cannot sign in/);
    expect(needed).not.toMatch(/Sign in, then try again/);
    expect(hfProblemMessage({ kind: "rate-limited", seconds: 60 }, NO_SIGN_IN)).not.toMatch(/Signing in/);
  });
});

describe("signInFailureMessage", () => {
  it("is silent when the user cancelled", () => {
    expect(signInFailureMessage(HF_ERRORS.cancelled)).toBeNull();
    expect(signInFailureMessage(new Error(HF_ERRORS.cancelled))).toBeNull();
  });

  it("explains the outcomes the backend names", () => {
    expect(signInFailureMessage(HF_ERRORS.denied)).toMatch(/declined/);
    expect(signInFailureMessage(HF_ERRORS.timeout)).toMatch(/timed out/);
    expect(signInFailureMessage(HF_ERRORS.notConfigured)).toMatch(/not set up/);
    expect(signInFailureMessage(HF_ERRORS.signInInProgress)).toMatch(/already waiting/);
  });

  it("passes any other failure on in a sentence", () => {
    expect(signInFailureMessage("Token endpoint returned HTTP 500")).toBe(
      "Could not sign in to Hugging Face: Token endpoint returned HTTP 500",
    );
  });
});
