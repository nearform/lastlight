/**
 * The community workflows listed on /docs/workflows/community.
 *
 * To list a workflow, open a pull request on nearform/lastlight adding one
 * entry here. The workflow itself lives in any public repo (the shared one is
 * github.com/cliftonc/lastlight-workflows), laid out as an overlay folder with
 * a README. The page sorts the entries by name, so add yours anywhere.
 */
export interface CommunityWorkflow {
	/** The workflow's name, as in its `defineWorkflow({ name })`. */
	name: string;
	/** One sentence: what it does. */
	summary: string;
	/** The folder or repo holding it (its README is the install guide). */
	source: string;
	/** Who maintains it: a GitHub user or org. */
	author: string;
	/** The oldest Last Light release it runs on, e.g. "0.54.1". */
	lastlight: string;
	/**
	 * Everything an operator must have or set up before it works: other
	 * services, MCP servers configured on the instance, sign-ins, sandbox
	 * profiles. Shown prominently: most workflows need at least one.
	 */
	prerequisites: string[];
	/** How it is started, in plain words. */
	triggers: string[];
	/** MCP servers it uses (each must be in `pi.mcp.servers` and listed for it). */
	mcpServers?: string[];
	/** Short labels for the filter, e.g. "publishing", "slack". */
	tags?: string[];
}

export const communityWorkflows: CommunityWorkflow[] = [
	{
		name: 'fling',
		summary:
			'Publishes a page about an issue, a PR or a Slack request to the repo’s own Fling site (one site per repo, a page per issue, an index of them) and replies with the link.',
		source: 'https://github.com/cliftonc/lastlight-workflows/tree/main/fling',
		author: 'cliftonc',
		lastlight: '0.54.1',
		prerequisites: [
			'A Fling server (e.g. infinitesoftwarefactory.com) and an account for the bot to publish as',
			'The Fling MCP server configured on the instance (pi.mcp.servers.fling, with oauth) and enabled for this workflow (pi.workflows.fling)',
			'The bot signed in to Fling: lastlight mcp login fling',
		],
		triggers: ['@<bot> fling … on an issue or PR, or any mention classified as a fling request', 'A Slack message classified as a fling request that names a repo'],
		mcpServers: ['fling'],
		tags: ['publishing', 'mcp', 'slack'],
	},
];
