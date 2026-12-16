/**
 * The subject template names (#501 §6) and the build prompts that use them:
 * a run about a GitHub issue, a Jira ticket or nothing at all (a Slack-thread
 * build) renders the right PR body and commit messages, and never `#0`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { renderTemplate as render, type TemplateContext } from "lastlight-workflow-engine";
import { deriveSubjectVars, subjectVars } from "#src/workflows/subject-vars.js";

const PROMPTS = join(__dirname, "../../workflows/prompts");
const prompt = (name: string) => readFileSync(join(PROMPTS, name), "utf8");
/** The prompts read only the names under test; the rest of a run's context is irrelevant here. */
const renderTemplate = (template: string, vars: Record<string, unknown>) => render(template, vars as unknown as TemplateContext);
const TICKET = { site: "acme.atlassian.net", key: "KAN-7" };

describe("subjectVars", () => {
  it("a GitHub issue: #N, and Closes #N so the merge closes it", () => {
    expect(subjectVars({ issueNumber: 42 })).toEqual({ subjectRef: "#42", subjectLink: "Closes #42", forSubject: " for #42" });
  });

  it("a Jira ticket: its key, and a link plus the marker Last Light reads back (plan §8)", () => {
    expect(subjectVars({ ticket: TICKET })).toEqual({
      subjectRef: "KAN-7",
      subjectLink: "Jira: [KAN-7](https://acme.atlassian.net/browse/KAN-7)\n\n<!-- lastlight:jira KAN-7 -->",
      forSubject: " for KAN-7",
    });
  });

  it("a PR: referred to, but nothing to close", () => {
    expect(subjectVars({ prNumber: 12 })).toEqual({ subjectRef: "#12", subjectLink: "", forSubject: " for #12" });
  });

  it("no subject (a Slack-thread build): all empty", () => {
    expect(subjectVars({})).toEqual({ subjectRef: "", subjectLink: "", forSubject: "" });
  });
});

describe("deriveSubjectVars (from a run's own vars)", () => {
  it("an issue run: its number, closed on merge", () => {
    expect(deriveSubjectVars({ issueNumber: 42 })).toEqual(subjectVars({ issueNumber: 42 }));
  });

  it("a PR run (issueNumber is the PR's number, as dispatch writes it): referred to, nothing to close", () => {
    expect(deriveSubjectVars({ issueNumber: 12, prNumber: 12 })).toEqual({ subjectRef: "#12", subjectLink: "", forSubject: " for #12" });
  });

  it("a run with both an issue and a PR: the issue's", () => {
    expect(deriveSubjectVars({ issueNumber: 42, prNumber: 12 }).subjectLink).toBe("Closes #42");
  });

  it("a Jira run, from its trigger id; no number is 0", () => {
    expect(deriveSubjectVars({ issueNumber: 0, triggerId: "jira:acme.atlassian.net:KAN-7" })).toEqual(subjectVars({ ticket: TICKET }));
  });

  it("nothing, or a Slack trigger: all empty", () => {
    expect(deriveSubjectVars({ issueNumber: 0 })).toEqual(subjectVars({}));
    expect(deriveSubjectVars({ triggerId: "slack:T1:C1:1700000000.000100" })).toEqual(subjectVars({}));
  });
});

describe("the build prompts with each subject", () => {
  // `issueNumber` is 0 on a run with none, as dispatch freezes it.
  const ctx = (s: Parameters<typeof subjectVars>[0]) => ({ issueNumber: s.issueNumber ?? 0, ...subjectVars(s) });

  it("pr.md ties the PR to a Jira ticket with its link and marker, and to nothing on a Slack build", () => {
    const jira = renderTemplate(prompt("pr.md"), ctx({ ticket: TICKET }));
    expect(jira).toContain("(reference KAN-7)");
    expect(jira).toContain("Jira: [KAN-7](https://acme.atlassian.net/browse/KAN-7)");
    expect(jira).toContain("<!-- lastlight:jira KAN-7 -->");
    expect(jira).not.toMatch(/Closes #/);

    const slack = renderTemplate(prompt("pr.md"), ctx({}));
    expect(slack).not.toMatch(/Closes #|reference #|#0/);

    expect(renderTemplate(prompt("pr.md"), ctx({ issueNumber: 42 }))).toContain("Closes #42");
  });

  it("no build prompt renders #0 or a bare # for a Jira or a Slack run", () => {
    for (const name of ["pr.md", "architect.md", "executor.md", "fix.md", "guardrails.md", "reviewer.md", "re-reviewer.md"]) {
      for (const s of [{ ticket: TICKET }, {}]) {
        const out = renderTemplate(prompt(name), { ...ctx(s), skipAgentPublish: false, externalizeArtifacts: false, fixCycle: 1 });
        expect(out, `${name} ${JSON.stringify(s)}`).not.toMatch(/#0\b|for #["\s)]|— Issue #/);
      }
    }
  });

  it("guardrails only asks to comment on a GitHub issue when there is one", () => {
    expect(renderTemplate(prompt("guardrails.md"), ctx({ ticket: TICKET }))).not.toContain("github_add_issue_comment");
    expect(renderTemplate(prompt("guardrails.md"), ctx({ issueNumber: 42 }))).toContain("github_add_issue_comment on issue #42");
  });

  it("commit messages name the subject, or nothing", () => {
    const arch = (s: Parameters<typeof subjectVars>[0]) =>
      renderTemplate(prompt("architect.md"), { ...ctx(s), skipAgentPublish: false });
    expect(arch({ ticket: TICKET })).toContain('message: "docs: architect plan for KAN-7"');
    expect(arch({ issueNumber: 42 })).toContain('message: "docs: architect plan for #42"');
    expect(arch({})).toContain('message: "docs: architect plan"');
  });
});

describe("explore-read.md with a Jira ticket's context", () => {
  it("renders the ticket a Jira run read, and nothing new for a GitHub run", () => {
    const ticket = "Jira ticket KAN-7: Add dark mode\nhttps://acme.atlassian.net/browse/KAN-7";
    const jira = renderTemplate(prompt("explore-read.md"), { issueNumber: 0, issueTitle: "Add dark mode", ticketContext: ticket });
    expect(jira).toContain("**Jira ticket**");
    expect(jira).toContain(ticket);
    expect(jira).not.toContain("Fetch issue #");

    const github = renderTemplate(prompt("explore-read.md"), { issueNumber: 42, issueTitle: "Add dark mode", issueBody: "" });
    expect(github).not.toContain("Jira ticket");
    expect(github).toContain("Fetch issue #42");
  });
});
