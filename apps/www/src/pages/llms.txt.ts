import type { APIRoute } from 'astro';
import { docsNav } from '../data/docs-nav';

const SITE_PAGES: Array<{ path: string; label: string; description?: string }> = [
  { path: '/', label: 'Home', description: 'Overview of what Last Light is and what it does' },
  { path: '/run-it', label: 'Run it', description: 'Quick path to get Last Light running against your own repos' },
  { path: '/security', label: 'Security', description: 'Sandboxing, network egress, credential gateway, token scopes, and a secure deployment checklist' },
  { path: '/faq', label: 'FAQ', description: 'Common questions about cost, safety, and supported runtimes' },
  { path: '/releases', label: 'Releases', description: 'Every release, newest first, from the GitHub Release notes' },
];

const EXTERNAL: Array<{ url: string; label: string; description?: string }> = [
  { url: 'https://github.com/nearform/lastlight', label: 'GitHub repository', description: 'Source code, issues, and releases' },
  { url: 'https://github.com/orgs/nearform/projects/112', label: 'Roadmap', description: 'GitHub Project tracking planned work' },
  { url: 'https://cliftonc.nl/blog/the-harness-is-the-product.md', label: 'The harness is the product', description: 'Author\'s blog post explaining where Last Light fits in the broader agent-harness landscape' },
];

export const GET: APIRoute = async ({ site }) => {
  const origin = (site?.origin ?? 'https://lastlight.dev').replace(/\/$/, '');

  const lines: string[] = [
    '# Last Light',
    '',
    "> An open-source software factory that keeps the lights on in GitHub repos you've moved on from.",
    '',
    'Last Light is a self-hostable software factory for your GitHub org — a durable workflow engine (TypeScript workflows on OpenWorkflow, recorded in its own database) that runs an agentic-pi-powered AI agent in per-phase Docker containers (gondolin micro-VMs for local development) with downscoped GitHub tokens. Chat runs in-process via `@earendil-works/pi-ai`. It triages issues, reviews PRs, fixes small things, runs scheduled repo-health reports, posts a weekly per-repo digest to Slack, chats over Slack, and takes questions, explorations and builds from Jira Cloud tickets — moving work down a production line of Architect / Executor / Reviewer roles and pausing at approval gates the maintainer can resume from a comment. The harness is the product: the prompts, skills and config behind every workflow are files you can override; the agent runtime, sandboxing, and policy gates are the engine that keeps the line running.',
    '',
    '## Site',
    '',
    ...SITE_PAGES.map((p) => {
      const desc = p.description ? `: ${p.description}` : '';
      const mdPath = p.path === '/' ? '/index.md' : `${p.path}.md`;
      return `- [${p.label}](${origin}${mdPath})${desc}`;
    }),
    '',
  ];

  for (const section of docsNav) {
    lines.push(`## Docs: ${section.title}`);
    lines.push('');
    for (const item of section.items) {
      lines.push(`- [${item.label}](${origin}/docs/${item.slug}.md)`);
    }
    lines.push('');
  }

  lines.push('## External');
  lines.push('');
  for (const ext of EXTERNAL) {
    const desc = ext.description ? `: ${ext.description}` : '';
    lines.push(`- [${ext.label}](${ext.url})${desc}`);
  }
  lines.push('');

  return new Response(lines.join('\n'), {
    headers: { 'Content-Type': 'text/plain; charset=utf-8' },
  });
};
